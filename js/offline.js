// Offline functionality using IndexedDB
class OfflineManager {
  constructor() {
    this.dbName = 'AttendIQOffline';
    this.version = 1;
    this.db = null;
    this.init();
  }

  async init() {
    // Register service worker
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js');
    }

    // Initialize IndexedDB
    this.db = await this.openDB();
    this.setupNetworkListener();
  }

  openDB() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(this.dbName, this.version);
      
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
      
      request.onupgradeneeded = (event) => {
        const db = event.target.result;
        
        // Store for offline attendance
        if (!db.objectStoreNames.contains('attendance')) {
          const store = db.createObjectStore('attendance', { keyPath: 'id', autoIncrement: true });
          store.createIndex('sessionId', 'sessionId', { unique: false });
        }
        
        // Store for sessions
        if (!db.objectStoreNames.contains('sessions')) {
          db.createObjectStore('sessions', { keyPath: 'sessionId' });
        }
      };
    });
  }

  // Save attendance offline
  async saveOfflineAttendance(data) {
    const transaction = this.db.transaction(['attendance'], 'readwrite');
    const store = transaction.objectStore('attendance');
    
    const offlineData = {
      ...data,
      offline: true,
      timestamp: Date.now()
    };
    
    await store.add(offlineData);
    this.showOfflineMessage('Attendance saved offline');
  }

  // Sync offline data when online
  async syncOfflineData() {
    if (!navigator.onLine) return;

    const transaction = this.db.transaction(['attendance'], 'readwrite');
    const store = transaction.objectStore('attendance');
    const request = store.getAll();

    request.onsuccess = async () => {
      const offlineRecords = request.result.filter(r => r.offline);
      
      for (const record of offlineRecords) {
        try {
          // Send to server
          const response = await fetch('/api/mark-attendance', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(record)
          });

          if (response.ok) {
            // Remove from offline storage
            await store.delete(record.id);
            console.log('Synced offline attendance:', record.id);
          }
        } catch (error) {
          console.error('Sync failed:', error);
        }
      }
    };
  }

  setupNetworkListener() {
    window.addEventListener('online', () => {
      this.showOfflineMessage('Back online - syncing data...', 'success');
      this.syncOfflineData();
    });

    window.addEventListener('offline', () => {
      this.showOfflineMessage('You are offline - data will be saved locally', 'warning');
    });
  }

  showOfflineMessage(message, type = 'info') {
    const div = document.createElement('div');
    div.className = `offline-message ${type}`;
    div.textContent = message;
    div.style.cssText = `
      position: fixed; top: 20px; right: 20px; z-index: 9999;
      padding: 10px 15px; border-radius: 5px; color: white;
      background: ${type === 'success' ? '#4CAF50' : type === 'warning' ? '#FF9800' : '#2196F3'};
    `;
    
    document.body.appendChild(div);
    setTimeout(() => div.remove(), 3000);
  }

  // Check if online
  isOnline() {
    return navigator.onLine;
  }
}

// Initialize offline manager
const offlineManager = new OfflineManager();