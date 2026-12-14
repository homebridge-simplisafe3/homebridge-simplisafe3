import type { API, PlatformAccessory, Service, WithUUID } from 'homebridge';
import type SimpliSafe3 from '../simplisafe';
import type { Logger } from '../simplisafe';

class SimpliSafe3Accessory {
    declare id: string;
    declare log: Logger;
    declare debug: boolean;
    declare name: string;
    declare simplisafe: SimpliSafe3;
    declare api: API;
    declare uuid: string;
    declare accessory: PlatformAccessory;
    services: WithUUID<typeof Service>[] = [];

    constructor (name: string, id: string, log: Logger, debug: boolean, simplisafe: SimpliSafe3, api: API) {
        this.id = id;
        this.log = log;
        this.debug = debug;
        this.name = name;
        this.simplisafe = simplisafe;
        this.api = api;
        this.uuid = this.api.hap.uuid.generate(id);
    }

    identify(callback: () => void): void {
        if (this.debug) this.log(`Identify request for ${this.name}`);
        callback();
    }

    createAccessory(): PlatformAccessory {
        const newAccessory = new this.api.platformAccessory(this.name, this.uuid);
        this.setupServices(newAccessory);
        this.setAccessory(newAccessory);
        return newAccessory;
    }

    setAccessory(accessory: PlatformAccessory): void {
        this.accessory = accessory;
        // homebridge passes these args but its types omit them
        this.accessory.on('identify', ((paired: boolean, callback: () => void) => this.identify(callback)) as () => void);
    }

    setupServices(accessory: PlatformAccessory): void {
        for (const service of this.services) {
            accessory.addService(service as unknown as Service); // constructors are accepted too
        }
    }
}

export default SimpliSafe3Accessory;
