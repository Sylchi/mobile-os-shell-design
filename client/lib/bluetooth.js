function getBluetooth() {
    if (typeof navigator === 'undefined')
        return null;
    const scope = navigator;
    return scope.bluetooth ?? null;
}
export function isBluetoothSupported() {
    return getBluetooth() !== null;
}
/**
 * Opens the browser's native Bluetooth chooser. Must be called from a user
 * gesture, and only works on secure origins (https or localhost).
 */
export async function connectBluetoothDevice() {
    const bluetooth = getBluetooth();
    if (!bluetooth) {
        throw new Error('Web Bluetooth is not available in this browser');
    }
    const device = await bluetooth.requestDevice({
        acceptAllDevices: true,
        optionalServices: ['battery_service', 'device_information'],
    });
    let battery = null;
    try {
        const server = await device.gatt?.connect();
        if (server) {
            try {
                const service = await server.getPrimaryService('battery_service');
                const characteristic = await service.getCharacteristic('battery_level');
                const value = await characteristic.readValue();
                battery = value ? value.getUint8(0) : null;
            }
            catch {
                battery = null;
            }
        }
    }
    catch {
        battery = null;
    }
    return {
        id: device.id,
        name: device.name?.trim() || 'Bluetooth device',
        battery,
        connectedAt: new Date().toISOString(),
    };
}
