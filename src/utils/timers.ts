/**
 * Retardo máximo admitido por setTimeout en Node.js (2^31 - 1 ms, unos 24,8 días).
 * Con valores mayores, Node.js emite TimeoutOverflowWarning y usa 1 ms en su lugar.
 */
export const MAX_TIMEOUT_MS = 2_147_483_647;
