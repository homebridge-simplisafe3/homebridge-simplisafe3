import type { API, Perms, PlatformAccessory } from 'homebridge';

type ErrorCallback = (err: Error) => void;

class SS3UnreachableAccessory {
    declare api: API;
    declare accessory: PlatformAccessory;

    // This is a dummy accessory used to let Homebridge know that the real
    // accessory is not reachable (due to rate limiting)

    constructor(accessory: PlatformAccessory, api: API) {
        this.api = api;
        this.setAccessory(accessory);
    }

    identify(callback: ErrorCallback): void {
        const err = new Error('Identify not supported');
        callback(err);
    }

    setAccessory(accessory: PlatformAccessory): void {
        this.accessory = accessory;
        // homebridge passes these args but its types omit them
        this.accessory.on('identify', ((paired: boolean, callback: ErrorCallback) => this.identify(callback)) as () => void);

        for (const service of accessory.services) {
            if (service.UUID == this.api.hap.Service.AccessoryInformation.UUID) {
                // Don't mess with the accessory information
                continue;
            }

            for (const characteristic of service.characteristics) {
                if (characteristic.props.perms.indexOf('pr' as Perms) > -1) {
                    // Read
                    characteristic.on('get', callback => this.unreachable(callback));
                }

                if (characteristic.props.perms.indexOf('pw' as Perms) > -1) {
                    // Write
                    characteristic.on('set', (state, callback) => this.unreachable(callback));
                }
            }
        }
    }

    clearAccessory(): void {
        for (const service of this.accessory.services) {
            if (service.UUID == this.api.hap.Service.AccessoryInformation.UUID) {
                // Don't mess with the accessory information
                continue;
            }

            for (const characteristic of service.characteristics) {
                if (characteristic.props.perms.indexOf('pr' as Perms) > -1) {
                    // Read
                    characteristic.removeAllListeners('get');
                }

                if (characteristic.props.perms.indexOf('pw' as Perms) > -1) {
                    // Write
                    characteristic.removeAllListeners('set');
                }
            }
        }
    }

    updateReachability(): boolean {
        return false;
    }

    unreachable(callback: ErrorCallback): void {
        const err = new Error('Accessory unreachable');
        callback(err);
    }

}

export default SS3UnreachableAccessory;
