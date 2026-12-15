import axios from 'axios';
import type { AxiosError, AxiosRequestConfig } from 'axios';
import axiosRetry from 'axios-retry';
import WebSocket from 'ws';
import EventEmitter from 'events';
import { AUTH_EVENTS } from './lib/authManager';
import type { SimpliSafe3AuthenticationManager } from './lib/authManager';

export const VALID_ALARM_STATES = [
    'off',
    'home',
    'away'
];

export const VALD_LOCK_STATES = [
    'lock',
    'unlock'
];

export const SENSOR_TYPES = {
    'APP': 0,
    'KEYPAD': 1,
    'KEYCHAIN': 2,
    'PANIC_BUTTON': 3,
    'MOTION_SENSOR': 4,
    'ENTRY_SENSOR': 5,
    'GLASSBREAK_SENSOR': 6,
    'CO_SENSOR': 7,
    'SMOKE_SENSOR': 8,
    'WATER_SENSOR': 9,
    'FREEZE_SENSOR': 10,
    'SIREN': 11,
    'SIREN_2': 13,
    'SMOKE_CO_SENSOR': 14,
    'DOORLOCK': 16,
    'MOTION_SENSOR_2': 20,
    'CAMERA': 23,
    'DOORLOCK_2': 253
};

export const EVENT_TYPES = {
    ALARM_TRIGGER: 'ALARM_TRIGGER',
    ALARM_OFF: 'ALARM_OFF',
    ALARM_DISARM: 'ALARM_DISARM',
    ALARM_CANCEL: 'ALARM_CANCEL',
    HOME_EXIT_DELAY: 'HOME_EXIT_DELAY',
    HOME_ARM: 'HOME_ARM',
    AWAY_EXIT_DELAY: 'AWAY_EXIT_DELAY',
    AWAY_ARM: 'AWAY_ARM',
    MOTION: 'MOTION',
    ENTRY: 'ENTRY',
    CAMERA_MOTION: 'CAMERA_MOTION',
    DOORBELL: 'DOORBELL',
    DOORLOCK_LOCKED: 'DOORLOCK_LOCKED',
    DOORLOCK_UNLOCKED: 'DOORLOCK_UNLOCKED',
    DOORLOCK_ERROR: 'DOORLOCK_ERROR',
    POWER_OUTAGE: 'POWER_OUTAGE',
    POWER_RESTORED: 'POWER_RESTORED',
    USER_INITIATED_TEST: 'USER_INITIATED_TEST',
};

export interface Sensor {
    serial: string;
    type?: number;
    name?: string;
    setting?: {
        off?: number;
        home?: number;
        away?: number;
        [key: string]: unknown;
    };
    flags?: {
        offline?: boolean;
        lowBattery?: boolean;
        [key: string]: unknown;
    };
    status?: {
        triggered?: boolean;
        smokeTriggered?: boolean;
        coTriggered?: boolean;
        tamper?: boolean;
        malfunction?: boolean;
        temperature?: number; // fahrenheit
        [key: string]: unknown;
    };
    [key: string]: unknown;
}

export interface Camera {
    uuid: string;
    serial?: string;
    model: string;
    status?: string;
    cameraSettings: {
        cameraName?: string;
        pictureQuality: string;
        shutterOff?: string;
        shutterHome?: string;
        shutterAway?: string;
        admin: {
            firmwareVersion: string;
            fps: number;
            bitRate: number;
            webRTCProvider?: string;
            [key: string]: unknown;
        };
        [key: string]: unknown;
    };
    supportedFeatures?: {
        privacyShutter?: boolean;
        doorbell?: boolean;
        wired?: boolean;
        aspectRatio?: string;
        [key: string]: unknown;
    };
    [key: string]: unknown;
}

export interface AlarmSystem {
    serial: string;
    alarmState: string;
    isAlarming?: boolean;
    powerOutage?: boolean;
    connType?: string;
    cameras?: Camera[];
    [key: string]: unknown;
}

export interface Subscription {
    sid: number;
    sStatus: number;
    activated: number;
    location: {
        account: string;
        system?: AlarmSystem;
        [key: string]: unknown;
    };
    [key: string]: unknown;
}

export interface Lock {
    serial: string;
    name?: string;
    flags?: {
        offline?: boolean;
        lowBattery?: boolean;
        [key: string]: unknown;
    };
    status: {
        lockState: number;
        lockJamState?: number;
        lockDisabled?: number;
        [key: string]: unknown;
    };
    [key: string]: unknown;
}

export interface LiveKitDetails {
    liveKitURL: string;
    userToken: string;
    [key: string]: unknown;
}

export interface SSEventData {
    sid: number | string;
    eventType?: string;
    eventCid?: number;
    sensorSerial?: string;
    sensorType?: number;
    messageBody?: string;
    internal?: {
        mainCamera?: string;
        [key: string]: unknown;
    };
    video?: Record<string, {
        timestamp?: number;
        _links?: Record<string, { href?: string }>;
        [key: string]: unknown;
    }>;
    [key: string]: unknown;
}

interface SocketMessage {
    source?: string;
    type?: string;
    data: SSEventData;
}

type LogFn = (...args: unknown[]) => void;
export type Logger = LogFn & { error: LogFn; warn: LogFn; info: LogFn; debug: LogFn };

interface Subscriber<T> {
    id: string;
    callback: (item: T) => void;
}

export class RateLimitError extends Error {
    // SimpliSafe passes response bodies here, which Error stringifies
    constructor(...params: unknown[]) {
        super(...(params as [string?]));
        // Maintains proper stack trace for where our error was thrown (only available on V8)
        if (Error.captureStackTrace) {
            Error.captureStackTrace(this, RateLimitError);
        }
        this.name = 'RateLimitError';
    }
}

const subscriptionCacheTime = 3000; // ms
const sensorCacheTime = 3000; // ms
const rateLimitInitialInterval = 60000; // ms
const rateLimitMaxInterval = 2 * 60 * 60 * 1000; // ms
const sensorRefreshLockoutDuration = 20000; // ms
const errorSuppressionDuration = 5 * 60 * 1000; // ms
const alarmRefreshInterval = 62000; // ms, avoid overlap with sensor refresh

const wsUrl = 'wss://socketlink.prd.aser.simplisafe.com';
const socketRetryInterval = 1000; //ms
const socketHeartbeatInterval = 60 * 1000; //ms

const ssApi = axios.create({
    baseURL: 'https://api.simplisafe.com/v1'
});

const pluginUserAgent = 'homebridge-simplisafe3';
const appHubApi = axios.create({
    baseURL: 'https://app-hub.prd.aser.simplisafe.com',
    headers: {
        'User-Agent': pluginUserAgent,
        'Accept': 'application/json, text/plain, */*'
    }
});

class SimpliSafe3 extends EventEmitter {

    declare log: Logger;
    declare debug: boolean | undefined;
    authManager: SimpliSafe3AuthenticationManager;
    userId?: number;
    subId?: number;
    accountNumber?: string;
    socket?: WebSocket | null;
    lastSubscriptionRequests: Record<number, { subscription: Subscription } | null> = {};
    lastSensorRequest?: { sensors: Sensor[] } | null;
    lastLockRequest?: Lock[] | null;
    alarmRefreshIntervalID?: ReturnType<typeof setInterval>;
    alarmSubscriptions: Subscriber<AlarmSystem>[] = [];
    sensorRefreshIntervalID?: ReturnType<typeof setInterval>;
    sensorRefreshTime: number;
    refreshLockoutTimeoutID?: ReturnType<typeof setTimeout>;
    refreshLockoutEnabled = false;
    sensorSubscriptions: Subscriber<Sensor>[] = [];
    errorSupperessionTimeoutID?: ReturnType<typeof setTimeout>;
    nSuppressedErrors?: number;
    storagePath: string;
    nSocketConnectFailures = 0;
    socketHeartbeatIntervalID?: ReturnType<typeof setInterval>;
    socketIsAlive?: boolean;
    isAwaitingSocketReconnect?: boolean;
    isBlocked!: boolean;
    nextBlockInterval = rateLimitInitialInterval;
    nextAttempt = 0;

    constructor(sensorRefreshTime = 15000, authManager: SimpliSafe3AuthenticationManager, storagePath: string, log?: Logger, debug?: boolean) {
        super();
        this.sensorRefreshTime = sensorRefreshTime;
        this.log = log || (console.log as Logger);
        this.debug = debug;
        this.storagePath = storagePath;
        this.authManager = authManager;
        this.authManager.on(AUTH_EVENTS.REFRESH_CREDENTIALS_FAILURE, () => {
            if (this.socket) this.handleSocketConnectionFailure();
        });

        axiosRetry(ssApi, { retries: 2 });

        this.resetRateLimitHandler();
    }

    resetRateLimitHandler(): void {
        this.isBlocked = false;
        this.nextBlockInterval = rateLimitInitialInterval;
    }

    setRateLimitHandler(): void {
        this.isBlocked = true;
        this.nextAttempt = Date.now() + this.nextBlockInterval;
        if (this.nextBlockInterval < rateLimitMaxInterval) {
            this.nextBlockInterval = this.nextBlockInterval * 2;
        }
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async request<T = any>(params: AxiosRequestConfig): Promise<T> {
        if (this.isBlocked && Date.now() < this.nextAttempt) {
            const err = new RateLimitError('Blocking request: rate limited');
            throw err;
        }

        if (!this.authManager.isAuthenticated()) {
            try {
                await this.authManager.refreshCredentials();
                if (this.debug) this.log('Credentials refreshed successfully after failed request');
            } catch (err) {
                const credentialsErr = err as AxiosError;
                if (this.debug) this.log.error('Recovery credentials refresh failed with error:', credentialsErr.toJSON ? credentialsErr.toJSON() : credentialsErr);
                if (credentialsErr.isAxiosError) {
                    throw new Error(`${credentialsErr.response!.status}: ${credentialsErr.response!.statusText}`);
                } else {
                    throw credentialsErr;
                }
            }
        }

        try {
            const response = await ssApi.request({
                ...params,
                headers: {
                    ...params.headers,
                    Authorization: `${this.authManager.tokenType} ${this.authManager.accessToken}`
                }
            });
            this.resetRateLimitHandler();
            return response.data;
        } catch (e) {
            const err = e as AxiosError;
            if (!err.response) {
                const rateLimitError = new RateLimitError(err);
                this.log.error('SSAPI request failed, request blocked (rate limit or auth failure?).');
                this.setRateLimitHandler();
                throw rateLimitError;
            }

            const statusCode = err.response.status;
            if (statusCode == 403) {
                this.log.error('SSAPI request failed, request blocked (rate limit or auth failure?).');
                if (this.debug) this.log.error('SSAPI request received a response error with code 403:', err.response.statusText);
                this.setRateLimitHandler();
                throw new RateLimitError(err.response.data);
            } else {
                throw err.response.data;
            }
        }
    }

    async getUserId(): Promise<number> {
        if (this.userId) {
            return this.userId;
        }

        const data = await this.request<{ userId: number }>({
            method: 'GET',
            url: '/api/authCheck'
        });
        this.userId = data.userId;
        return this.userId;
    }

    async getSubscriptions(): Promise<Subscription[]> {
        const userId = await this.getUserId();
        const data = await this.request<{ subscriptions: Subscription[] }>({
            method: 'GET',
            url: `/users/${userId}/subscriptions?activeOnly=false`
        });

        // sStatus 7: Unmonitored & self-monitoring
        // sStatus 10: Standard
        // sStatus 20: Interactive
        let subscriptions = data.subscriptions.filter(s => [7, 10, 20].includes(s.sStatus));

        if (this.accountNumber) {
            subscriptions = subscriptions.filter(s => s.location.account === this.accountNumber);
        }

        // Free trials can have same accountNumber but only one should be "activated"
        if (subscriptions.length > 1) subscriptions = subscriptions.filter(s => s.activated > 0);

        if (subscriptions.length == 1) {
            this.subId = subscriptions[0].sid;
        }

        return subscriptions;
    }

    async getSubscription(forceRefresh = false): Promise<Subscription> {
        let subscriptionId = this.subId;

        if (!subscriptionId) {
            const subs = await this.getSubscriptions();
            if (subs.length == 1) {
                subscriptionId = subs[0].sid;
            } else if (subs.length == 0) {
                throw new Error('No matching monitoring plans found. Check your account and ensure you have an active plan.');
            } else {
                const accountNumbers = subs.map(s => s.location.account);
                throw new Error(`Multiple accounts found. You must specify an account number in the plugin settings. See README https://github.com/homebridge-simplisafe3/homebridge-simplisafe3#subscriptionid-account-number for more info. The account numbers found were: ${accountNumbers.join(', ')}.`);
            }
        }

        if (forceRefresh || !this.lastSubscriptionRequests[subscriptionId]) {
            this.lastSubscriptionRequests[subscriptionId] = await this.request<{ subscription: Subscription }>({
                method: 'GET',
                url: `/subscriptions/${subscriptionId}/`
            })
                .then(sub => {
                    return sub;
                })
                .catch(err => {
                    throw err;
                })
                .finally(() => {
                    setTimeout(() => {
                        this.lastSubscriptionRequests[subscriptionId] = null;
                    }, subscriptionCacheTime);
                });
        }

        const data = this.lastSubscriptionRequests[subscriptionId]!;
        return data.subscription;
    }

    setDefaultSubscription(accountNumber: string): void {
        if (!accountNumber) {
            throw new Error('Account Number not defined');
        }

        this.accountNumber = accountNumber;
    }

    async getAlarmSystem(forceRefresh = false): Promise<AlarmSystem> {
        const subscription = await this.getSubscription(forceRefresh);

        if (subscription.location && subscription.location.system) {
            return subscription.location.system;
        } else {
            throw new Error('Subscription format not understood:', subscription as ErrorOptions);
        }
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async setAlarmState(newState: string): Promise<any> {
        const state = newState.toLowerCase();

        if (VALID_ALARM_STATES.indexOf(state) == -1) {
            throw new Error('Invalid target state');
        }

        if (!this.subId) {
            await this.getSubscription();
        }

        const data = await this.request({
            method: 'POST',
            url: `/ss3/subscriptions/${this.subId}/state/${state}`
        });

        this.handleSensorRefreshLockout();

        return data;
    }

    async getSensors(forceUpdate = false, forceRefresh = false): Promise<Sensor[]> {
        if (!this.subId) {
            await this.getSubscription();
        }

        if (forceRefresh || !this.lastSensorRequest) {
            this.lastSensorRequest = await this.request<{ sensors: Sensor[] }>({
                method: 'GET',
                url: `/ss3/subscriptions/${this.subId}/sensors?forceUpdate=${forceUpdate ? 'true' : 'false'}`
            })
                .then(data => {
                    return data;
                })
                .catch(err => {
                    throw err;
                })
                .finally(() => {
                    setTimeout(() => {
                        this.lastSensorRequest = null;
                    }, sensorCacheTime);
                });
        }

        const data = this.lastSensorRequest!;
        return data.sensors;
    }

    async getCameras(forceRefresh = false): Promise<Camera[]> {
        const system = await this.getAlarmSystem(forceRefresh);

        if (system.cameras) {
            return system.cameras;
        } else {
            throw new Error('Error getting alarm system');
        }
    }

    // Idle cameras stop publishing, so the SimpliSafe apps wake them before every stream
    async wakeCameras(): Promise<void> {
        if (!this.subId) {
            await this.getSubscription();
        }

        if (!this.authManager.isAuthenticated()) {
            await this.authManager.refreshCredentials();
        }

        await appHubApi.request({
            method: 'POST',
            url: `/v1/ss3/subscriptions/${this.subId}/camera-wakeup`,
            headers: {
                Authorization: `${this.authManager.tokenType} ${this.authManager.accessToken}`,
                'Content-Type': 'application/json'
            },
            data: { wakeAll: true }
        });
    }

    // Returns LiveKit room details for cameras (internally 'MIST')
    // token is short lived so it must be fetched per stream, not cached
    async getCameraLiveView(cameraUuid: string): Promise<LiveKitDetails & { cameraStatus: unknown }> {
        if (this.isBlocked && Date.now() < this.nextAttempt) {
            throw new RateLimitError('Blocking request: rate limited');
        }

        if (!this.subId) {
            await this.getSubscription();
        }

        if (!this.authManager.isAuthenticated()) {
            await this.authManager.refreshCredentials();
        }

        try {
            const response = await appHubApi.request<{ liveKitDetails?: LiveKitDetails; cameraStatus?: unknown }>({
                method: 'GET',
                url: `/v2/cameras/${cameraUuid}/${this.subId}/live-view`,
                headers: {
                    Authorization: `${this.authManager.tokenType} ${this.authManager.accessToken}`
                }
            });
            this.resetRateLimitHandler();

            const details = response.data && response.data.liveKitDetails;
            if (!details || !details.liveKitURL || !details.userToken) {
                throw new Error(`Unexpected live-view response: ${JSON.stringify(response.data)}`);
            }

            return { ...details, cameraStatus: response.data.cameraStatus };
        } catch (e) {
            const err = e as AxiosError;
            if (err.response && err.response.status === 403) {
                this.setRateLimitHandler();
                throw new RateLimitError(err.response.data);
            }
            throw err;
        }
    }

    async getLocks(forceRefresh?: boolean): Promise<Lock[]> {
        if (!this.subId) {
            await this.getSubscription();
        }

        if (forceRefresh || !this.lastLockRequest) {
            this.lastLockRequest = await this.request<Lock[]>({
                method: 'GET',
                url: `/doorlock/${this.subId}`
            })
                .then(data => {
                    return data;
                })
                .catch(err => {
                    throw err;
                })
                .finally(() => {
                    setTimeout(() => {
                        this.lastLockRequest = null;
                    }, sensorCacheTime);
                });
        }

        const data = this.lastLockRequest!;
        this.refreshLockoutEnabled = data.length > 0;
        return data;

    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async setLockState(lockId: string, newState: string): Promise<any> {
        const state = newState.toLowerCase();

        if (VALD_LOCK_STATES.indexOf(state) == -1) {
            throw new Error('Invalid target state');
        }

        if (!this.subId) {
            await this.getSubscription();
        }

        const data = await this.request({
            method: 'POST',
            url: `/doorlock/${this.subId}/${lockId}/state`,
            data: {
                state: state
            }
        });

        return data;
    }

    async startListening(): Promise<void> {
        if (this.socket) return;

        if (!this.authManager.isAuthenticated()) {
            this.log.error('Socket connect ignored: Not authenticated with SimpliSafe');
            this.handleSocketConnectionFailure();
            return;
        }

        const userId = await this.getUserId();
        this.socket = new WebSocket(wsUrl, {
            handshakeTimeout: 5000
        });

        this.socket.on('open', () => {
            if (this.debug) this.log('SSAPI socket `open`');
            this.socket!.send(JSON.stringify({
                'datacontenttype': 'application/json',
                'type': 'com.simplisafe.connection.identify',
                'time': new Date().toISOString(),
                'id': `ts:${Date.now()}`,
                'specversion': '1.0',
                'source': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.0 Safari/605.1.15',
                'data': {
                    'auth': {
                        'schema': 'bearer',
                        'token': this.authManager.accessToken,
                    },
                    'join': [`uid:${userId}`]
                }
            }));
        });

        this.socket.on('close', () => {
            if (this.debug) this.log.error('SSAPI socket `closed`');
            this.log.warn('SimpliSafe real time events disconnected.');
            this.handleSocketConnectionFailure();
        });

        this.socket.on('error', (err) => {
            if (this.debug) this.log.error('SSAPI socket `error`:', err);
            this.log.warn('SimpliSafe real time events disconnected.');
            this.handleSocketConnectionFailure();
        });

        this.socket.on('unexpected-response', (reason) => {
            if (this.debug) this.log('SSAPI socket received unexpected-response:', reason);
            this.handleSocketConnectionFailure();
        });

        this.socket.on('pong', () => {
            if (this.debug) this.log('SSAPI socket `heartbeat`');
            this.socketIsAlive = true;
        });

        this.socket.on('message', (raw) => {
            const message: SocketMessage = JSON.parse(raw.toString());

            if (this.debug && !['service', 'messagequeue'].includes(message.source!)) this.log('SSAPI socket received message:', message);

            if (message.source == 'service') {
                switch (message.type) {
                case 'com.simplisafe.service.hello':
                    if (this.debug) this.log('SSAPI socket `hello`');
                    break;
                case 'com.simplisafe.service.registered':
                    if (this.debug) this.log('SSAPI socket `registered`');
                    break;
                case 'com.simplisafe.namespace.subscribed':
                    if (this.debug) this.log('SSAPI socket `subscribed`');
                    this.log('SimpliSafe real time events connected.');
                    this.nSocketConnectFailures = 0;
                    this.socketIsAlive = true;

                    // heartbeat
                    this.socketHeartbeatIntervalID = setInterval(() => {
                        if (!this.socketIsAlive) {
                            if (this.debug) this.log('SSAPI socket heartbeat lost');
                            this.handleSocketConnectionFailure();
                            return;
                        } else {
                            this.socketIsAlive = false;
                            this.socket!.ping();
                        }
                    }, socketHeartbeatInterval + (5000 * Math.random()));
                    break;
                default:
                    if (this.debug) this.log('Received unknown service message:', message);
                }
            } else if (message.source == 'messagequeue') {
                const data = message.data;
                if (data.sid != this.subId) {
                    // Ignore event as it doesn't relate to this account
                    return;
                }

                switch (data.eventType) {
                case 'alarm':
                    if (data.eventCid == 1601) {
                        this.emit(EVENT_TYPES.USER_INITIATED_TEST, data);
                    } else {
                        this.emit(EVENT_TYPES.ALARM_TRIGGER, data);
                    }
                    break;
                case 'alarmCancel':
                    this.emit(EVENT_TYPES.ALARM_OFF, data);
                    break;
                case 'cameraStatus':
                    // nothing to do
                    break;
                case 'activity':
                case 'activityQuiet':
                default:
                    // if it's not an alarm event, check by eventCid
                    switch (data.eventCid) {
                    case 1400:
                    case 1407:
                        // 1400 is disarmed with Master PIN, 1407 is disarmed with Remote
                        this.emit(EVENT_TYPES.ALARM_DISARM, data);
                        this.handleSensorRefreshLockout();
                        break;
                    case 1406:
                        this.emit(EVENT_TYPES.ALARM_CANCEL, data);
                        this.handleSensorRefreshLockout();
                        break;
                    case 1409:
                        this.emit(EVENT_TYPES.MOTION, data);
                        break;
                    case 9441:
                        this.emit(EVENT_TYPES.HOME_EXIT_DELAY, data);
                        break;
                    case 3441:
                    case 3491:
                        this.emit(EVENT_TYPES.HOME_ARM, data);
                        this.handleSensorRefreshLockout();
                        break;
                    case 9401:
                    case 9407:
                        // 9401 is for Keypad, 9407 is for Remote
                        this.emit(EVENT_TYPES.AWAY_EXIT_DELAY, data);
                        break;
                    case 3401:
                    case 3407:
                    case 3487:
                    case 3481:
                        // 3401 is for Keypad, 3407 is for Remote
                        this.emit(EVENT_TYPES.AWAY_ARM, data);
                        this.handleSensorRefreshLockout();
                        break;
                    case 1429:
                        this.emit(EVENT_TYPES.ENTRY, data);
                        break;
                    case 1110:
                    case 1154:
                    case 1159:
                    case 1162:
                    case 1132:
                    case 1134:
                    case 1120:
                        this.emit(EVENT_TYPES.ALARM_TRIGGER, data);
                        break;
                    case 1170:
                        this.emit(EVENT_TYPES.CAMERA_MOTION, data);
                        break;
                    case 1301:
                        this.emit(EVENT_TYPES.POWER_OUTAGE, data);
                        break;
                    case 3301:
                        this.emit(EVENT_TYPES.POWER_RESTORED, data);
                        break;
                    case 1458:
                        this.emit(EVENT_TYPES.DOORBELL, data);
                        break;
                    case 9700:
                        this.emit(EVENT_TYPES.DOORLOCK_UNLOCKED, data);
                        break;
                    case 9701:
                        this.emit(EVENT_TYPES.DOORLOCK_LOCKED, data);
                        break;
                    case 9703:
                        this.emit(EVENT_TYPES.DOORLOCK_ERROR, data);
                        break;
                    case 1350:
                        this.log.error('Base station WiFi lost, this plugin cannot communicate with the base station until it is restored.');
                        break;
                    case 3350:
                        this.log.warn('Base station WiFi restored.');
                        break;
                    case 1601:
                        // User-initiated test, handled above
                        break;
                    case 1602:
                        // Automatic test
                        break;
                    default:
                        // Unknown event
                        if (this.debug) this.log('Unknown SSAPI event:', data);
                        break;
                    }
                    break;
                }
            }
        });
    }

    handleSocketConnectionFailure(): void {
        if (this.isAwaitingSocketReconnect || (this.socket && this.socket.readyState === WebSocket.CONNECTING)) return; // a reconnect attempt is pending / running

        if (this.socket) {
            try {
                this.socket.removeAllListeners();
                this.socket.terminate();
            } catch (error) {
                if (this.debug) this.log.warn('SSAPI socket error occurred during termination, perhaps socket was not yet established.', error);
            }
            this.socket = null;
        }

        clearTimeout(this.socketHeartbeatIntervalID);
        this.socketIsAlive = false;

        const retryInterval = (2 ** this.nSocketConnectFailures) * socketRetryInterval;
        if (this.debug) this.log(`SSAPI socket connection lost. Next attempt will be in ${retryInterval/1000}s.`);
        setTimeout(async () => {
            this.isAwaitingSocketReconnect = false;
            await this.startListening();
        }, retryInterval);
        this.nSocketConnectFailures++;
        this.isAwaitingSocketReconnect = true;
    }

    subscribeToSensor(id: string, callback: (sensor: Sensor) => void): void {
        if (!this.sensorRefreshIntervalID) {
            this.sensorRefreshIntervalID = setInterval(async () => {
                if (this.sensorSubscriptions.length == 0) {
                    return;
                }

                if (this.refreshLockoutTimeoutID) {
                    if (this.debug) this.log('Sensor refresh lockout in effect, refresh blocked.');
                    return;
                }

                try {
                    const sensors = await this.getSensors(true);
                    for (const sensor of sensors) {
                        this.sensorSubscriptions
                            .filter(sub => sub.id === sensor.serial)
                            .map(sub => sub.callback(sensor));
                    }
                } catch (err) {
                    if (!(err instanceof RateLimitError)) { // never log rate limit errors as they are handled elsewhere
                        if (this.debug) {
                            if ((err as { statusCode?: number }).statusCode == 409) {
                                this.log.debug('Sensor refresh received SettingsInProgress error from the SimpliSafe API. Note this does not necessarily indicate a problem, just that the base station was busy.');
                            } else {
                                this.log.error('Sensor refresh received an error from the SimpliSafe API:', err);
                            }
                        } else {
                            this.handleErrorSuppression();
                        }
                    }
                }

            }, this.sensorRefreshTime);

        }

        this.sensorSubscriptions.push({
            id: id,
            callback: callback
        });
    }

    unsubscribeFromSensor(id: string): void {
        this.sensorSubscriptions = this.sensorSubscriptions.filter(sub => sub.id !== id);
        if (this.sensorSubscriptions.length == 0) {
            clearInterval(this.sensorRefreshIntervalID);
        }
    }

    subscribeToAlarmSystem(id: string, callback: (system: AlarmSystem) => void): void {
        if (!this.alarmRefreshIntervalID) {
            this.alarmRefreshIntervalID = setInterval(async () => {
                if (this.refreshLockoutTimeoutID) {
                    if (this.debug) this.log('Refresh lockout in effect, alarm system refresh blocked.');
                    return;
                }

                try {
                    const system = await this.getAlarmSystem(true);
                    this.alarmSubscriptions
                        .filter(sub => sub.id === system.serial)
                        .map(sub => sub.callback(system));
                } catch (err) {
                    if (!(err instanceof RateLimitError)) { // never log rate limit errors as they are handled elsewhere
                        if (this.debug) {
                            if ((err as { statusCode?: number }).statusCode == 409) {
                                this.log.warn('Alarm system refresh received a SettingsInProgress error from the SimpliSafe API.');
                            } else {
                                this.log.error('Alarm system refresh received an error from the SimpliSafe API:', err);
                            }
                        } else {
                            this.handleErrorSuppression();
                        }
                    }
                }

            }, alarmRefreshInterval);

        }

        this.alarmSubscriptions.push({
            id: id,
            callback: callback
        });
    }

    handleErrorSuppression(): void {
        if (!this.errorSupperessionTimeoutID) {
            this.nSuppressedErrors = 1;
            this.errorSupperessionTimeoutID = setTimeout(() => {
                if (!this.debug && this.nSuppressedErrors! > 0) this.log.warn(`${this.nSuppressedErrors} error${this.nSuppressedErrors! > 1 ? 's were' : ' was'} received from the SimpliSafe API while refreshing sensors in the last ${errorSuppressionDuration / 60000} minutes. These can usually be ignored if everything is working. Otherwise, enable debug logging for the plugin and restart to see detailed output.`);
                clearTimeout(this.errorSupperessionTimeoutID);
                this.errorSupperessionTimeoutID = undefined;
            }, errorSuppressionDuration);
        } else {
            this.nSuppressedErrors!++;
        }
    }

    handleSensorRefreshLockout(): void {
        if (!this.refreshLockoutEnabled) return;
        // avoid "smart lock not responding" error with refresh lockout, see issue #134
        clearTimeout(this.refreshLockoutTimeoutID);
        this.refreshLockoutTimeoutID = setTimeout(() => {
            this.refreshLockoutTimeoutID = undefined;
        }, sensorRefreshLockoutDuration);
    }

}

export default SimpliSafe3;
