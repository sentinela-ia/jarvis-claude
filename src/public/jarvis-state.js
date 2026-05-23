// JARVIS — State Store centralizado com pub/sub
//
// Substitui gradualmente as ~15 vars globais espalhadas (isRecording, voiceEnabled,
// currentLang, conclaveEnabled, realtimeActive, etc.) por um objeto único observável.
//
// Uso:
//   JarvisState.set('isRecording', true);
//   JarvisState.get('currentLang');
//   const unsub = JarvisState.subscribe('isRecording', (v, old) => { ... });
//   unsub(); // remove listener
//
// Compatibilidade: variáveis globais legacy continuam funcionando — o store é
// adicional, não obrigatório. Novas features devem usá-lo.

(function (global) {
  'use strict';

  const STORAGE_PREFIX = 'jarvis.state.';
  const PERSIST_KEYS = new Set([
    'currentLang', 'ttsVoice', 'voiceEnabled', 'conclaveEnabled',
    'wakeWordEnabled', 'theme',
  ]);

  // Initial defaults — sobrescritos por localStorage se disponível
  const DEFAULTS = {
    // I/O state
    isRecording: false,
    voiceEnabled: true,
    realtimeActive: false,
    realtimeConnected: false,

    // Conversation state
    avatarState: 'idle',  // 'idle' | 'listening' | 'thinking' | 'speaking'
    currentLang: 'BR',    // 'BR' | 'EN' | 'ES'
    ttsVoice: 'ash',
    conclaveEnabled: true,
    wakeWordEnabled: false,

    // Screen capture state
    capturedScreen: null,
    liveScreenMode: false,

    // UI state
    activeTab: 'principal',
    theme: 'dark',

    // System state
    serverOnline: true,
    claudeOnline: true,
    openaiOnline: true,
  };

  function loadPersisted(key, fallback) {
    if (!PERSIST_KEYS.has(key)) return fallback;
    try {
      const raw = localStorage.getItem(STORAGE_PREFIX + key);
      if (raw === null) {
        // Suporte legacy: chaves antigas sem prefixo
        const legacy = localStorage.getItem(key) ?? localStorage.getItem('jarvis-' + key);
        if (legacy !== null) return JSON.parse(JSON.stringify(legacy));
        return fallback;
      }
      return JSON.parse(raw);
    } catch {
      return fallback;
    }
  }

  function persist(key, value) {
    if (!PERSIST_KEYS.has(key)) return;
    try {
      localStorage.setItem(STORAGE_PREFIX + key, JSON.stringify(value));
    } catch {}
  }

  class StateStore {
    constructor(defaults) {
      this._data = {};
      this._listeners = new Map();
      this._wildcardListeners = new Set();
      for (const [k, v] of Object.entries(defaults)) {
        this._data[k] = loadPersisted(k, v);
      }
    }

    get(key) {
      return this._data[key];
    }

    getAll() {
      return Object.freeze({ ...this._data });
    }

    set(key, value) {
      const old = this._data[key];
      if (old === value) return value;
      this._data[key] = value;
      persist(key, value);
      this._notify(key, value, old);
      return value;
    }

    update(patch) {
      for (const [k, v] of Object.entries(patch)) this.set(k, v);
    }

    subscribe(key, callback) {
      if (typeof callback !== 'function') return () => {};
      if (key === '*') {
        this._wildcardListeners.add(callback);
        return () => this._wildcardListeners.delete(callback);
      }
      if (!this._listeners.has(key)) this._listeners.set(key, new Set());
      this._listeners.get(key).add(callback);
      return () => {
        const set = this._listeners.get(key);
        if (set) set.delete(callback);
      };
    }

    _notify(key, value, old) {
      const listeners = this._listeners.get(key);
      if (listeners) {
        for (const fn of listeners) {
          try { fn(value, old, key); } catch (e) { console.error('[JarvisState]', e); }
        }
      }
      for (const fn of this._wildcardListeners) {
        try { fn(value, old, key); } catch (e) { console.error('[JarvisState]', e); }
      }
    }

    // Debug helpers
    debug() {
      console.table(this._data);
      return this._data;
    }

    reset(key) {
      if (key) this.set(key, DEFAULTS[key]);
      else for (const k of Object.keys(DEFAULTS)) this.set(k, DEFAULTS[k]);
    }
  }

  const store = new StateStore(DEFAULTS);
  global.JarvisState = store;

  // Atalho dev — toolbox no console:
  //   JarvisState.debug() — dump
  //   JarvisState.set('avatarState', 'thinking') — manual trigger
  if (typeof window !== 'undefined') window.JarvisState = store;
})(typeof window !== 'undefined' ? window : globalThis);
