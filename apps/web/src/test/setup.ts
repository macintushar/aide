import "@testing-library/jest-dom/vitest"
import { cleanup } from "@testing-library/react"
import { afterEach } from "vitest"

// Auto-cleanup only registers via globals, which we don't enable — do it explicitly.
afterEach(() => {
  cleanup()
})

// Node 22+ exposes an experimental `localStorage` global that is disabled
// (returns undefined) unless started with --localstorage-file, and it shadows
// jsdom's implementation. Provide an in-memory Storage so tests see one.
if (typeof globalThis.localStorage === "undefined") {
  const store = new Map<string, string>()
  const storage: Storage = {
    get length() {
      return store.size
    },
    clear: () => store.clear(),
    getItem: (key) => store.get(String(key)) ?? null,
    key: (index) => [...store.keys()][index] ?? null,
    removeItem: (key) => void store.delete(String(key)),
    setItem: (key, value) => void store.set(String(key), String(value)),
  }
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: storage,
  })
}

// jsdom does not implement window.matchMedia, which theme-provider relies on.
Object.defineProperty(window, "matchMedia", {
  writable: true,
  value: (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }),
})
