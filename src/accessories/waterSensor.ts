import type { AxiosError } from 'axios';
import type { API, CharacteristicGetCallback, PlatformAccessory, Service } from 'homebridge';
import SimpliSafe3Accessory from './ss3Accessory';
import type SimpliSafe3 from '../simplisafe';
import type { Logger, Sensor } from '../simplisafe';

class SS3WaterSensor extends SimpliSafe3Accessory {
    declare reachable: boolean;
    declare service?: Service;

    constructor(name: string, id: string, log: Logger, debug: boolean, simplisafe: SimpliSafe3, api: API) {
        super(name, id, log, debug, simplisafe, api);
        this.reachable = true;
        this.services.push(this.api.hap.Service.LeakSensor);

        this.startListening();
    }

    setAccessory(accessory: PlatformAccessory): void {
        super.setAccessory(accessory);

        this.accessory.getService(this.api.hap.Service.AccessoryInformation)!
            .setCharacteristic(this.api.hap.Characteristic.Manufacturer, 'SimpliSafe')
            .setCharacteristic(this.api.hap.Characteristic.Model, 'Water Sensor')
            .setCharacteristic(this.api.hap.Characteristic.SerialNumber, this.id);

        this.service = this.accessory.getService(this.api.hap.Service.LeakSensor)!;
        this.service.getCharacteristic(this.api.hap.Characteristic.LeakDetected)
            .on('get', async callback => this.getState(callback));

        this.service.getCharacteristic(this.api.hap.Characteristic.StatusLowBattery)
            .on('get', async callback => this.getBatteryStatus(callback));

        this.refreshState();
    }

    async updateReachability(): Promise<boolean | undefined> {
        try {
            const sensors = await this.simplisafe.getSensors();
            const sensor = sensors.find(sen => sen.serial === this.id);
            if (!sensor) {
                this.reachable = false;
            } else {
                if (sensor.flags) {
                    this.reachable = !sensor.flags.offline;
                } else {
                    this.reachable = false;
                }
            }

            return this.reachable;
        } catch (err) {
            this.log.error(`An error occurred while updating reachability for ${this.name}`);
            this.log.error(err);
        }
    }

    async getSensorInformation(): Promise<Sensor> {
        try {
            const sensors = await this.simplisafe.getSensors(true);
            const sensor = sensors.find(sen => sen.serial === this.id);

            if (!sensor) {
                throw new Error('Could not find sensor');
            }

            return sensor;
        } catch (e) {
            const err = e as AxiosError;
            throw new Error('An error occurred while getting sensor:', err.toJSON ? err.toJSON() : err);
        }
    }

    async getState(callback: CharacteristicGetCallback, forceRefresh = false): Promise<void> {
        if (this.simplisafe.isBlocked && Date.now() < this.simplisafe.nextAttempt) {
            return callback(new Error('Request blocked (rate limited)'));
        }

        if (!forceRefresh) {
            const characteristic = this.service!.getCharacteristic(this.api.hap.Characteristic.LeakDetected);
            return callback(null, characteristic.value);
        }

        try {
            const sensor = await this.getSensorInformation();

            if (!sensor.status) {
                throw new Error('Sensor response not understood');
            }

            const leak = sensor.status.triggered;
            const homekitState = leak ? this.api.hap.Characteristic.LeakDetected.LEAK_DETECTED : this.api.hap.Characteristic.LeakDetected.LEAK_NOT_DETECTED;
            callback(null, homekitState);

        } catch (err) {
            callback(new Error(`An error occurred while getting sensor state: ${err}`));
        }
    }

    async getBatteryStatus(callback: CharacteristicGetCallback): Promise<void> {
        // No need to ping API for this and HomeKit is not very patient when waiting for it
        const characteristic = this.service!.getCharacteristic(this.api.hap.Characteristic.StatusLowBattery);
        return callback(null, characteristic.value);
    }

    startListening(): void {
        this.simplisafe.subscribeToSensor(this.id, sensor => {
            if (this.service) {
                if (sensor.status) {
                    if (sensor.status.triggered) {
                        this.service.updateCharacteristic(this.api.hap.Characteristic.LeakDetected, this.api.hap.Characteristic.LeakDetected.LEAK_DETECTED);
                    } else {
                        this.service.updateCharacteristic(this.api.hap.Characteristic.LeakDetected, this.api.hap.Characteristic.LeakDetected.LEAK_NOT_DETECTED);
                    }
                }

                if (sensor.flags) {
                    if (sensor.flags.lowBattery) {
                        this.service.updateCharacteristic(this.api.hap.Characteristic.StatusLowBattery, this.api.hap.Characteristic.StatusLowBattery.BATTERY_LEVEL_LOW);
                    } else {
                        this.service.updateCharacteristic(this.api.hap.Characteristic.StatusLowBattery, this.api.hap.Characteristic.StatusLowBattery.BATTERY_LEVEL_NORMAL);
                    }
                }
            }
        });
    }

    async refreshState(): Promise<void> {
        if (this.debug) this.log('Refreshing sensor state');
        try {
            const sensor = await this.getSensorInformation();
            if (!sensor.status || !sensor.flags) {
                throw new Error('Sensor response not understood');
            }

            const leak = sensor.status.triggered;
            const homekitSensorState = leak ? this.api.hap.Characteristic.LeakDetected.LEAK_DETECTED : this.api.hap.Characteristic.LeakDetected.LEAK_NOT_DETECTED;

            const batteryLow = sensor.flags.lowBattery;
            const homekitBatteryState = batteryLow ? this.api.hap.Characteristic.StatusLowBattery.BATTERY_LEVEL_LOW : this.api.hap.Characteristic.StatusLowBattery.BATTERY_LEVEL_NORMAL;

            this.service!.updateCharacteristic(this.api.hap.Characteristic.LeakDetected, homekitSensorState);
            this.service!.updateCharacteristic(this.api.hap.Characteristic.StatusLowBattery, homekitBatteryState);

            if (this.debug) this.log(`Updated current leak, battery state for ${this.name}: ${leak}, ${batteryLow}`);

        } catch (err) {
            this.log.error('An error occurred while refreshing state');
            this.log.error(err);
        }
    }

}

export default SS3WaterSensor;
