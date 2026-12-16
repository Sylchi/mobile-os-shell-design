/**
 * Browser calls for the host radios. The server owns iwd/BlueZ; these helpers
 * only shape requests and surface the JSON the panels render.
 */
import { apiGet, apiPost } from './api-client.js';

export const getWifi = () => apiGet('/api/network/wifi');
export const getBluetooth = () => apiGet('/api/network/bluetooth');

export const scanWifi = () => apiPost('/api/network/wifi/scan', {});
export const connectWifi = (ssid, password) => apiPost('/api/network/wifi/connect', { ssid, password });
export const disconnectWifi = () => apiPost('/api/network/wifi/disconnect', {});
export const setWifiPower = on => apiPost('/api/network/wifi/power', { on });

export const scanBluetooth = (seconds = 8) => apiPost('/api/network/bluetooth/scan', { seconds });
export const setBluetoothPower = on => apiPost('/api/network/bluetooth/power', { on });
export const pairBluetooth = address => apiPost('/api/network/bluetooth/pair', { address });
export const connectBluetooth = address => apiPost('/api/network/bluetooth/connect', { address });
export const disconnectBluetooth = address => apiPost('/api/network/bluetooth/disconnect', { address });
export const forgetBluetooth = address => apiPost('/api/network/bluetooth/forget', { address });
