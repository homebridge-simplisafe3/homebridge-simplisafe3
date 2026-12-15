import ffmpegPath from 'ffmpeg-for-homebridge';
import isDocker from 'is-docker';
import type { API, CameraController, Characteristic, CharacteristicGetCallback, PlatformAccessory, Service, WithUUID } from 'homebridge';

import SimpliSafe3Accessory from './ss3Accessory';
import { EVENT_TYPES } from '../simplisafe';
import type SimpliSafe3 from '../simplisafe';
import type { Camera, Logger, SSEventData } from '../simplisafe';
import type SimpliSafe3AuthenticationManager from '../lib/authManager';

import StreamingDelegate from '../lib/streamingDelegate';

type FfmpegOptions = string | Record<string, string | number | false>;

export interface CameraOptions {
    ffmpegPath?: string;
    enableHwaccelRpi?: boolean;
    sourceOptions?: FfmpegOptions;
    videoOptions?: FfmpegOptions;
    audioOptions?: FfmpegOptions;
}

class SS3Camera extends SimpliSafe3Accessory {
    declare cameraDetails: Camera;
    declare cameraOptions: CameraOptions | null;
    declare authManager: SimpliSafe3AuthenticationManager;
    declare reachable: boolean;
    declare nSocketConnectFailures: number;
    declare ffmpegPath: string;
    declare streamingDelegate: StreamingDelegate;
    declare controller: CameraController;
    declare motionIsTriggered?: boolean;

    constructor(
        name: string,
        id: string,
        cameraDetails: Camera,
        cameraOptions: CameraOptions | null,
        log: Logger,
        debug: boolean,
        simplisafe: SimpliSafe3,
        authManager: SimpliSafe3AuthenticationManager,
        api: API
    ) {
        super(name, id, log, debug, simplisafe, api);
        this.cameraDetails = cameraDetails;
        this.cameraOptions = cameraOptions;
        this.authManager = authManager;
        this.reachable = true;
        this.nSocketConnectFailures = 0;

        this.ffmpegPath = isDocker() ? 'ffmpeg' : ffmpegPath!;
        if (this.debug && isDocker()) this.log('Detected running in docker, initializing with docker-bundled ffmpeg');
        if (this.cameraOptions && this.cameraOptions.ffmpegPath) {
            this.ffmpegPath = this.cameraOptions.ffmpegPath;
        }

        this.streamingDelegate = new StreamingDelegate(this);
        this.controller = this.streamingDelegate.controller;

        if (this.isUnsupported()) {
            this.log.warn(`Camera '${this.name}' streams via '${this.getWebRTCProvider()}' which is not supported yet. Please report it, with debug logs, at https://github.com/homebridge-simplisafe3/homebridge-simplisafe3/discussions/240`);
        }

        this.startListening();
    }

    setAccessory(accessory: PlatformAccessory): void {
        super.setAccessory(accessory);

        this.accessory.getService(this.api.hap.Service.AccessoryInformation)!
            .setCharacteristic(this.api.hap.Characteristic.Manufacturer, 'SimpliSafe')
            .setCharacteristic(this.api.hap.Characteristic.Model, this.cameraDetails.model)
            .setCharacteristic(this.api.hap.Characteristic.SerialNumber, this.id)
            .setCharacteristic(this.api.hap.Characteristic.FirmwareRevision, this.cameraDetails.cameraSettings.admin.firmwareVersion);

        this.accessory.configureController(this.controller);

        // add motion sensor after configureController as HKSV creates it own linked motion service
        if (!this.accessory.getService(this.api.hap.Service.MotionSensor)) this.accessory.addService(this.api.hap.Service.MotionSensor);
        this.accessory.getService(this.api.hap.Service.MotionSensor)!
            .getCharacteristic(this.api.hap.Characteristic.MotionDetected)
            .on('get', callback => this.getState(callback, this.accessory.getService(this.api.hap.Service.MotionSensor)!, this.api.hap.Characteristic.MotionDetected));

        // add doorbell after configureController as HKSV creates it own linked motion service
        if (this.isDoorbell()) {
            if (!this.accessory.getService(this.api.hap.Service.Doorbell)) this.accessory.addService(this.api.hap.Service.Doorbell);
            this.accessory.getService(this.api.hap.Service.Doorbell)!
                .getCharacteristic(this.api.hap.Characteristic.ProgrammableSwitchEvent)
                .on('get', callback => this.getState(callback, this.accessory.getService(this.api.hap.Service.Doorbell)!, this.api.hap.Characteristic.ProgrammableSwitchEvent));
        }
    }

    getState(callback: CharacteristicGetCallback, service: Service, characteristicType: WithUUID<new () => Characteristic>): void {
        if (this.simplisafe.isBlocked && Date.now() < this.simplisafe.nextAttempt) {
            callback(new Error('Request blocked (rate limited)'));
            return;
        }
        const characteristic = service.getCharacteristic(characteristicType);
        callback(null, characteristic.value);
    }

    async updateReachability(): Promise<boolean | undefined> {
        try {
            const cameras = await this.simplisafe.getCameras();
            const camera = cameras.find(cam => cam.uuid === this.id);
            if (!camera) {
                this.reachable = false;
            } else {
                this.reachable = camera.status == 'online';
            }

            return this.reachable;
        } catch (err) {
            this.log.error(`An error occurred while updating reachability for ${this.name}`);
            this.log.error(err);
        }
    }

    supportsPrivacyShutter(): boolean | undefined {
        // so far SS001 & SS003
        return this.cameraDetails.supportedFeatures && this.cameraDetails.supportedFeatures.privacyShutter;
    }

    // 'legacy' streams FLV from media.simplisafe.com, 'livekit' uses LiveKit keyed on admin.webRTCProvider,
    // not model (newer cameras use codenames e.g. 'mockingbird')
    getWebRTCProvider(): string | undefined {
        return this.cameraDetails.cameraSettings
            && this.cameraDetails.cameraSettings.admin
            && this.cameraDetails.cameraSettings.admin.webRTCProvider;
    }

    getStreamProvider(): 'legacy' | 'livekit' | 'none' {
        const provider = this.getWebRTCProvider();

        if (!provider || provider === 'simplisafe') return 'legacy';
        if (provider === 'mist') return 'livekit';
        return 'none';
    }

    isUnsupported(): boolean {
        return this.getStreamProvider() === 'none';
    }

    isDoorbell(): boolean {
        return !!(this.cameraDetails.supportedFeatures && this.cameraDetails.supportedFeatures.doorbell);
    }

    startListening(): void {
        this.simplisafe.on(EVENT_TYPES.CAMERA_MOTION, (data: SSEventData) => {
            if (!this._validateEvent(EVENT_TYPES.CAMERA_MOTION, data)) return;
            this.streamingDelegate.refreshSnapshotFromEvent(data);
            this.accessory.getService(this.api.hap.Service.MotionSensor)!.updateCharacteristic(this.api.hap.Characteristic.MotionDetected, true);
            this.motionIsTriggered = true;
            setTimeout(() => {
                this.accessory.getService(this.api.hap.Service.MotionSensor)!.updateCharacteristic(this.api.hap.Characteristic.MotionDetected, false);
                this.motionIsTriggered = false;
            }, 5000);
        });
        this.simplisafe.on(EVENT_TYPES.DOORBELL, (data: SSEventData) => {
            if (!this._validateEvent(EVENT_TYPES.DOORBELL, data)) return;
            this.streamingDelegate.refreshSnapshotFromEvent(data);
            this.accessory.getService(this.api.hap.Service.Doorbell)!.getCharacteristic(this.api.hap.Characteristic.ProgrammableSwitchEvent).setValue(0);
        });
    }

    _validateEvent(event: string, data: SSEventData): boolean {
        let valid;
        if (!this.accessory || !data) valid = false;
        else {
            const eventCameraIds = [data.sensorSerial];
            if (data.internal) eventCameraIds.push(data.internal.mainCamera);
            valid = eventCameraIds.indexOf(this.id) > -1;
        }

        if (this.debug && valid) this.log(`${this.name} camera received event: ${event}`);
        return valid;
    }
}

export default SS3Camera;
