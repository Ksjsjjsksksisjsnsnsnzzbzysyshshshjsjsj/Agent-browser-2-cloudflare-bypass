const DB_NAME = "NullFlareDB";
const DB_VERSION = 1;
const STORE_NAME = "artifacts";
const CACHE_MAX_SIZE = 100;
const MAX_QUEUE_LENGTH = 1000;
const MAX_BATCH_SIZE = 100;

const cache = new Map();

let dbInstance = null;
let dbPromise = null;

const writeQueue = [];
let queuedWriteCount = 0;
let processingQueue = false;

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

function errorMessage(error) {
  return error?.message || "unknown";
}

function cloneValue(value) {
  try {
    return structuredClone(value);
  } catch (error) {
    throw new TypeError(`Value is not structured-cloneable: ${errorMessage(error)}`);
  }
}

function clearDBConnection(db = dbInstance) {
  if (db && dbInstance === db) {
    dbInstance = null;
  }
  dbPromise = null;
}

function getDB() {
  if (dbInstance) {
    return Promise.resolve(dbInstance);
  }

  if (dbPromise) {
    return dbPromise;
  }

  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    let settled = false;

    const rejectOpen = (error) => {
      if (settled) {
        return;
      }
      settled = true;
      dbPromise = null;
      reject(error);
    };

    request.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: "key" });
      }
    };

    request.onsuccess = () => {
      const db = request.result;

      if (settled) {
        db.close();
        return;
      }

      settled = true;
      dbInstance = db;
      dbPromise = null;

      db.onversionchange = () => {
        db.close();
        clearDBConnection(db);
      };

      db.onclose = () => {
        clearDBConnection(db);
      };

      resolve(db);
    };

    request.onerror = () => {
      rejectOpen(new Error(`IndexedDB open failed: ${errorMessage(request.error)}`));
    };

    request.onblocked = () => {
      rejectOpen(new Error("IndexedDB open blocked"));
    };
  });

  return dbPromise;
}

function cacheSet(key, value) {
  if (cache.has(key)) {
    cache.delete(key);
  }

  if (cache.size >= CACHE_MAX_SIZE) {
    const oldestKey = cache.keys().next().value;
    cache.delete(oldestKey);
  }

  cache.set(key, cloneValue(value));
}

function cacheGet(key) {
  if (!cache.has(key)) {
    return { found: false };
  }

  const value = cache.get(key);
  cache.delete(key);
  cache.set(key, value);

  return { found: true, value: cloneValue(value) };
}

function validateKey(key) {
  if (typeof key !== "string" || key.length === 0) {
    throw new TypeError("Key must be a non-empty string");
  }
}

async function getArtifact(key) {
  validateKey(key);

  const cached = cacheGet(key);
  if (cached.found) {
    return cached;
  }

  const db = await getDB();

  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, "readonly");
    const store = transaction.objectStore(STORE_NAME);
    const request = store.get(key);
    let record;

    request.onsuccess = () => {
      record = request.result;
    };

    transaction.oncomplete = () => {
      if (record === undefined) {
        resolve({ found: false });
        return;
      }

      cacheSet(key, record.value);
      resolve({ found: true, value: cloneValue(record.value) });
    };

    transaction.onerror = () => {
      reject(new Error(`Get failed: ${errorMessage(transaction.error || request.error)}`));
    };

    transaction.onabort = () => {
      reject(new Error(`Get aborted: ${errorMessage(transaction.error || request.error)}`));
    };
  });
}

async function getArtifacts(keys) {
  if (!Array.isArray(keys)) {
    throw new TypeError("Keys must be an array");
  }

  const uniqueKeys = [...new Set(keys)];

  for (const key of uniqueKeys) {
    validateKey(key);
  }

  const found = Object.create(null);
  const foundKeys = new Set();
  const undefinedKeys = [];
  const toFetch = [];

  for (const key of uniqueKeys) {
    const cached = cacheGet(key);

    if (!cached.found) {
      toFetch.push(key);
      continue;
    }

    foundKeys.add(key);

    if (cached.value === undefined) {
      undefinedKeys.push(key);
    } else {
      found[key] = cached.value;
    }
  }

  if (toFetch.length > 0) {
    const db = await getDB();

    await new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE_NAME, "readonly");
      const store = transaction.objectStore(STORE_NAME);
      const records = new Map();

      for (const key of toFetch) {
        const request = store.get(key);
        request.onsuccess = () => {
          records.set(key, request.result);
        };
      }

      transaction.oncomplete = () => {
        for (const key of toFetch) {
          const record = records.get(key);

          if (record === undefined) {
            continue;
          }

          foundKeys.add(key);
          cacheSet(key, record.value);

          if (record.value === undefined) {
            undefinedKeys.push(key);
          } else {
            found[key] = cloneValue(record.value);
          }
        }

        resolve();
      };

      transaction.onerror = () => {
        reject(new Error(`Get transaction failed: ${errorMessage(transaction.error)}`));
      };

      transaction.onabort = () => {
        reject(new Error(`Get transaction aborted: ${errorMessage(transaction.error)}`));
      };
    });
  }

  const missing = uniqueKeys.filter((key) => !foundKeys.has(key));
  return { found, missing, undefinedKeys };
}

function enqueueWrite(entries) {
  if (queuedWriteCount + entries.length > MAX_QUEUE_LENGTH) {
    return Promise.reject(new Error("Write queue full"));
  }

  return new Promise((resolve, reject) => {
    writeQueue.push({ entries, resolve, reject });
    queuedWriteCount += entries.length;
    void processWriteQueue();
  });
}

async function putArtifact(key, value) {
  validateKey(key);
  const clonedValue = cloneValue(value);
  await enqueueWrite([[key, clonedValue]]);
}

function takeWriteBatch() {
  const operations = [];
  let entryCount = 0;

  while (writeQueue.length > 0) {
    const next = writeQueue[0];
    const nextCount = next.entries.length;

    if (operations.length > 0 && entryCount + nextCount > MAX_BATCH_SIZE) {
      break;
    }

    writeQueue.shift();
    queuedWriteCount -= nextCount;
    operations.push(next);
    entryCount += nextCount;

    if (entryCount >= MAX_BATCH_SIZE) {
      break;
    }
  }

  return operations;
}

function executeWriteBatch(db, operations) {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, "readwrite");
    const store = transaction.objectStore(STORE_NAME);

    for (const operation of operations) {
      for (const [key, value] of operation.entries) {
        store.put({ key, value });
      }
    }

    transaction.oncomplete = () => {
      resolve();
    };

    transaction.onerror = () => {
      reject(new Error(`Write transaction failed: ${errorMessage(transaction.error)}`));
    };

    transaction.onabort = () => {
      reject(new Error(`Write transaction aborted: ${errorMessage(transaction.error)}`));
    };
  });
}

function rejectOperations(operations, error) {
  for (const operation of operations) {
    operation.reject(error);
  }
}

async function processWriteQueue() {
  if (processingQueue || writeQueue.length === 0) {
    return;
  }

  processingQueue = true;

  try {
    let db;

    try {
      db = await getDB();
    } catch (error) {
      const queued = writeQueue.splice(0);
      queuedWriteCount = 0;
      rejectOperations(queued, error);
      return;
    }

    while (writeQueue.length > 0) {
      const operations = takeWriteBatch();

      try {
        await executeWriteBatch(db, operations);

        for (const operation of operations) {
          for (const [key, value] of operation.entries) {
            cacheSet(key, value);
          }
          operation.resolve();
        }
      } catch (error) {
        rejectOperations(operations, error);
      }

      if (writeQueue.length > 0) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }
  } finally {
    processingQueue = false;

    if (writeQueue.length > 0) {
      void processWriteQueue();
    }
  }
}

async function putArtifacts(artifacts) {
  if (!artifacts || typeof artifacts !== "object" || Array.isArray(artifacts)) {
    throw new TypeError("Artifacts must be an object");
  }

  const entries = Object.entries(artifacts);

  if (entries.length === 0) {
    throw new Error("At least one artifact required");
  }

  const clonedEntries = entries.map(([key, value]) => {
    validateKey(key);
    return [key, cloneValue(value)];
  });

  await enqueueWrite(clonedEntries);
}

function ok(payload = {}) {
  return { success: true, ...payload };
}

function fail(error) {
  return { success: false, error: typeof error === "string" ? error : errorMessage(error) };
}

function createAsyncMessageHandler(handler) {
  return (message, sender, sendResponse) => {
    Promise.resolve()
      .then(() => handler(message, sender))
      .then((response) => sendResponse(response))
      .catch((error) => {
        console.error("[runtime] Message handler error:", error);
        sendResponse(fail(error));
      });

    return true;
  };
}

chrome.runtime.onMessage.addListener(
  createAsyncMessageHandler(async (message, sender) => {
    if (!message || typeof message.type !== "string") {
      return fail("Invalid message format");
    }

    switch (message.type) {
      case "GET_DB": {
        const hasArtifact = hasOwn(message, "artifact");
        const hasArtifacts = hasOwn(message, "artifacts");

        if (hasArtifact === hasArtifacts) {
          return fail(hasArtifact ? "Provide either 'artifact' or 'artifacts', not both" : "GET_DB requires 'artifact' or 'artifacts'");
        }

        if (hasArtifact) {
          if (typeof message.artifact !== "string") {
            return fail("Invalid artifact parameter type");
          }

          const result = await getArtifact(message.artifact);
          const data = Object.create(null);

          if (!result.found) {
            return ok({ data, missing: [message.artifact] });
          }

          if (result.value === undefined) {
            return ok({ data, undefined: [message.artifact] });
          }

          data[message.artifact] = result.value;
          return ok({ data });
        }

        if (!Array.isArray(message.artifacts)) {
          return fail("Invalid artifacts parameter type");
        }

        const result = await getArtifacts(message.artifacts);
        return ok({
          data: result.found,
          ...(result.missing.length > 0 ? { missing: result.missing } : {}),
          ...(result.undefinedKeys.length > 0 ? { undefined: result.undefinedKeys } : {})
        });
      }

      case "SET_DB": {
        if (sender?.id !== chrome.runtime.id) {
          return fail("Unauthorized: invalid sender");
        }

        if (!hasOwn(message, "data")) {
          return fail("SET_DB requires 'data' object");
        }

        await putArtifacts(message.data);
        return ok();
      }

      default:
        return fail(`Unknown command: ${message.type}`);
    }
  })
);

async function initialiseDefaultArtifacts() {
  const db = await getDB();
  const defaults = [
    ["enabled", true],
    ["delay", 0]
  ];
  const inserted = [];

  await new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, "readwrite");
    const store = transaction.objectStore(STORE_NAME);

    for (const [key, value] of defaults) {
      const request = store.get(key);

      request.onsuccess = () => {
        if (request.result === undefined) {
          store.put({ key, value });
          inserted.push([key, value]);
        }
      };
    }

    transaction.oncomplete = resolve;

    transaction.onerror = () => {
      reject(
        new Error(
          `Default initialisation failed: ${errorMessage(transaction.error)}`
        )
      );
    };

    transaction.onabort = () => {
      reject(
        new Error(
          `Default initialisation aborted: ${errorMessage(transaction.error)}`
        )
      );
    };
  });

  for (const [key, value] of inserted) {
    cacheSet(key, value);
  }
}

void initialiseDefaultArtifacts().catch((error) => {
  console.error("[NullFlareDB] Failed to initialise defaults:", error);
});