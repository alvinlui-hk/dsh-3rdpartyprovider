/**
 * Vitest setup: React 19 requires the global act-environment flag for `act()`
 * (used by the react-test-renderer based client component tests).
 */
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
