import type { AxiosError } from 'axios';
import type { API, CharacteristicGetCallback, PlatformAccessory, Service } from 'homebridge';
import SimpliSafe3Accessory from './ss3Accessory';
import { EVENT_TYPES } from '../simplisafe';
import type SimpliSafe3 from '../simplisafe';
import type { Logger, Sensor, SSEventData } from '../simplisafe';

class SS3MotionSensor extends SimpliSafe3Accessory {
    declare reachable: boolean;
    declare service?: Service;

    constructor(name: string, id: string, log: Logger, debug: boolean, simplisafe: SimpliSafe3, api: API) {
        super(name, id, log, debug, simplisafe, api);
        this.reachable = true;
        this.services.push(this.api.hap.Service.MotionSensor);

        this.startListening();
    }

    setAccessory(accessory: PlatformAccessory): void {
        super.setAccessory(accessory);

        this.accessory.getService(this.api.hap.Service.AccessoryInformation)!
            .setCharacteristic(this.api.hap.Characteristic.Manufacturer, 'SimpliSafe')
            .setCharacteristic(this.api.hap.Characteristic.Model, 'Motion Sensor')
            .setCharacteristic(this.api.hap.Characteristic.SerialNumber, this.id);

        this.service = this.accessory.getService(this.api.hap.Service.MotionSensor)!;
        this.service.getCharacteristic(this.api.hap.Characteristic.MotionDetected)
            .on('get', callback => this.getState(callback));

        this.service.getCharacteristic(this.api.hap.Characteristic.StatusLowBattery)
            .on('get', async callback => this.getBatteryStatus(callback));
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

    getState(callback: CharacteristicGetCallback): void {
        if (this.simplisafe.isBlocked && Date.now() < this.simplisafe.nextAttempt) {
            return callback(new Error('Request blocked (rate limited)'));
        }

        const characteristic = this.service!.getCharacteristic(this.api.hap.Characteristic.MotionDetected);
        return callback(null, characteristic.value);
    }

    async getBatteryStatus(callback: CharacteristicGetCallback): Promise<void> {
        // No need to ping API for this and HomeKit is not very patient when waiting for it
        const characteristic = this.service!.getCharacteristic(this.api.hap.Characteristic.StatusLowBattery);
        return callback(null, characteristic.value);
    }

    startListening(): void {
        this.simplisafe.on(EVENT_TYPES.MOTION, (data: SSEventData) => {
            if (!this._validateEvent(EVENT_TYPES.MOTION, data)) return;
            this.accessory.getService(this.api.hap.Service.MotionSensor)!.updateCharacteristic(this.api.hap.Characteristic.MotionDetected, true);
            setTimeout(() => {
                this.accessory.getService(this.api.hap.Service.MotionSensor)!.updateCharacteristic(this.api.hap.Characteristic.MotionDetected, false);
            }, 10000);
        });

        this.simplisafe.subscribeToSensor(this.id, sensor => {
            if (sensor.flags) {
                if (sensor.flags.lowBattery) {
                    this.accessory.getService(this.api.hap.Service.MotionSensor)!.updateCharacteristic(this.api.hap.Characteristic.StatusLowBattery, this.api.hap.Characteristic.StatusLowBattery.BATTERY_LEVEL_LOW);
                } else {
                    this.accessory.getService(this.api.hap.Service.MotionSensor)!.updateCharacteristic(this.api.hap.Characteristic.StatusLowBattery, this.api.hap.Characteristic.StatusLowBattery.BATTERY_LEVEL_NORMAL);
                }
            }
        });
    }

    _validateEvent(event: string, data: SSEventData) {
        const valid = this.service && data && data.sensorSerial && data.sensorSerial == this.id;
        if (this.debug && valid) this.log(`Motion sensor '${this.name}' received event: ${event}`);
        return valid;
    }
}

export default SS3MotionSensor;
