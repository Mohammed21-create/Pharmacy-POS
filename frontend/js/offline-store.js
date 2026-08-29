/* global indexedDB, window */

/**
 * Local storage for offline POS use, backed by IndexedDB.
 *
 * Two object stores:
 *  - 'products'      a local copy of the cashier's branch catalog, refreshed
 *                     whenever the app successfully talks to the server. Used
 *                     to keep searching/scanning working with no connection.
 *  - 'pending_sales'  sales completed while offline, queued here until the
 *                     app is back online and can submit them for real.
 *
 * This never replaces the server as the source of truth - it's a local
 * fallback so a cashier isn't stuck when the connection drops, and every
 * queued sale is re-validated (stock, price) by the backend the moment it
 * syncs, exactly like a normal sale.
 */
const OfflineStore = (() => {
  const DB_NAME = 'pharmacy_pos_offline';
  const DB_VERSION = 1;
  let dbPromise = null;

  function isSupported() {
    return typeof window !== 'undefined' && 'indexedDB' in window;
  }

  function open() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      if (!isSupported()) {
        reject(new Error('IndexedDB not supported in this browser'));
        return;
      }
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('products')) {
          db.createObjectStore('products', { keyPath: '_id' });
        }
        if (!db.objectStoreNames.contains('pending_sales')) {
          db.createObjectStore('pending_sales', { keyPath: 'localId' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }

  async function withStore(storeName, mode, work) {
    try {
      const db = await open();
      return await new Promise((resolve, reject) => {
        const txn = db.transaction(storeName, mode);
        const store = txn.objectStore(storeName);
        const result = work(store);
        txn.oncomplete = () => resolve(result);
        txn.onerror = () => reject(txn.error);
      });
    } catch (err) {
      // IndexedDB missing/blocked (private browsing, old browser, etc.) -
      // offline support just silently becomes unavailable rather than
      // crashing the app for everyone else.
      console.warn('Offline storage unavailable:', err.message);
      return null;
    }
  }

  /** Replaces the whole local product catalog with a fresh copy from the server. */
  async function cacheProducts(products) {
    await withStore('products', 'readwrite', (store) => {
      store.clear();
      products.forEach((p) => store.put(p));
    });
  }

  async function getCachedProducts() {
    const result = await withStore('products', 'readonly', (store) => {
      return new Promise((resolve) => {
        const req = store.getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => resolve([]);
      });
    });
    return (await result) || [];
  }

  /** Optimistically reduces a cached product's quantity after an offline sale, so a second offline sale in a row can't oversell it. */
  async function decrementCachedQuantity(productId, amount) {
    await withStore('products', 'readwrite', (store) => {
      const getReq = store.get(productId);
      getReq.onsuccess = () => {
        const product = getReq.result;
        if (product) {
          product.quantity = Math.max(0, (Number(product.quantity) || 0) - amount);
          store.put(product);
        }
      };
    });
  }

  async function queueSale(sale) {
    await withStore('pending_sales', 'readwrite', (store) => store.put(sale));
  }

  async function getPendingSales() {
    const result = await withStore('pending_sales', 'readonly', (store) => {
      return new Promise((resolve) => {
        const req = store.getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => resolve([]);
      });
    });
    return (await result) || [];
  }

  async function removePendingSale(localId) {
    await withStore('pending_sales', 'readwrite', (store) => store.delete(localId));
  }

  return {
    isSupported,
    cacheProducts,
    getCachedProducts,
    decrementCachedQuantity,
    queueSale,
    getPendingSales,
    removePendingSale,
  };
})();
