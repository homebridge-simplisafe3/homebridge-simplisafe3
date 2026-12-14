const test = require('node:test');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');

// Use the HAP implementation provided by the installed Homebridge version.
const homebridgeRequire = createRequire(process.env.HOMEBRIDGE_TEST_PACKAGE || require.resolve('homebridge'));
let hap;
try {
    hap = homebridgeRequire('@homebridge/hap-nodejs');
} catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    hap = homebridgeRequire('hap-nodejs');
}

const initialize = require('../dist/index').default;

function sensorFixture(overrides = {}) {
    return {
        serial: 'test-combined-1',
        name: 'Test Smoke and CO',
        type: 14,
        flags: { offline: false, lowBattery: false },
        status: {
            smokeTriggered: false,
            coTriggered: false,
            tamper: false,
            malfunction: false,
            preSmokeAlarm: false,
        },
        ...overrides,
    };
}

function discoveryContext(sensors, excludedDevices = []) {
    const warnings = [];
    const errors = [];
    const subscriptions = [];
    const registrations = [];
    const log = () => {};
    log.warn = (...args) => warnings.push(args);
    log.error = (...args) => errors.push(args);
    log.info = () => {};
    let Platform;
    const api = {
        hap,
        platformAccessory: hap.Accessory,
        registerPlatform: (plugin, name, constructor) => { Platform = constructor; },
        registerPlatformAccessories: (plugin, name, accessories) => registrations.push(...accessories),
    };
    initialize(api);
    const simplisafe = {
        getSubscription: async () => ({ location: { system: { serial: 'test-system' } } }),
        getSensors: async () => sensors,
        getLocks: async () => [],
        subscribeToSensor: (id, callback) => subscriptions.push({ id, callback }),
    };
    const platform = Object.assign(Object.create(Platform.prototype), {
        api, log, simplisafe, excludedDevices,
        debug: false,
        enableCameras: false,
        devices: [],
        accessories: [{ UUID: hap.uuid.generate('test-system') }],
        cachedAccessoryConfig: [],
    });
    return { platform, simplisafe, warnings, errors, subscriptions, registrations };
}

test('discovers type 14 as one accessory with smoke and CO services', async () => {
    const { platform, warnings, subscriptions, registrations } = discoveryContext([sensorFixture()]);
    await platform.discoverSimpliSafeDevices();

    assert.equal(platform.devices.length, 1, 'type-14 detector must be discovered');
    platform.createNewPlatformAccessories();
    const accessory = registrations[0];
    assert.ok(accessory.getService(hap.Service.SmokeSensor));
    assert.ok(accessory.getService(hap.Service.CarbonMonoxideSensor));
    assert.equal(accessory.getService(hap.Service.SmokeSensor).getCharacteristic(hap.Characteristic.Name).value,
        'Test Smoke and CO Smoke');
    assert.equal(accessory.getService(hap.Service.CarbonMonoxideSensor).getCharacteristic(hap.Characteristic.Name).value,
        'Test Smoke and CO CO');
    assert.equal(accessory.getService(hap.Service.SmokeSensor).getCharacteristic(hap.Characteristic.ConfiguredName).value,
        'Test Smoke and CO Smoke');
    assert.equal(accessory.getService(hap.Service.CarbonMonoxideSensor).getCharacteristic(hap.Characteristic.ConfiguredName).value,
        'Test Smoke and CO CO');
    assert.equal(registrations.length, 1);
    assert.equal(subscriptions.length, 1);
    assert.equal(warnings.length, 0);
});

async function combinedContext(sensor = sensorFixture()) {
    const context = discoveryContext([sensor]);
    await context.platform.discoverSimpliSafeDevices();
    context.platform.createNewPlatformAccessories();
    context.device = context.platform.devices[0];
    context.accessory = context.registrations[0];
    await context.device.refreshState();
    return context;
}

function assertDetection(accessory, smoke, co) {
    const { Service, Characteristic: C } = hap;
    assert.equal(accessory.getService(Service.SmokeSensor).getCharacteristic(C.SmokeDetected).value,
        smoke ? C.SmokeDetected.SMOKE_DETECTED : C.SmokeDetected.SMOKE_NOT_DETECTED);
    assert.equal(accessory.getService(Service.CarbonMonoxideSensor).getCharacteristic(C.CarbonMonoxideDetected).value,
        co ? C.CarbonMonoxideDetected.CO_LEVELS_ABNORMAL : C.CarbonMonoxideDetected.CO_LEVELS_NORMAL);
}

for (const [smoke, co] of [[false, false], [true, false], [false, true], [true, true]]) {
    test(`initial refresh reports smoke=${smoke} and CO=${co} independently`, async () => {
        const sensor = sensorFixture();
        sensor.status.smokeTriggered = smoke;
        sensor.status.coTriggered = co;
        // The legacy field must not override either combined-detector field.
        sensor.status.triggered = !smoke;
        const { accessory, errors } = await combinedContext(sensor);
        assertDetection(accessory, smoke, co);
        assert.equal(errors.length, 0);
    });
}

test('sensor subscription updates both detection states and clears them independently', async () => {
    const { accessory, subscriptions } = await combinedContext();
    assert.equal(subscriptions[0].id, 'test-combined-1');
    for (const [smoke, co] of [[true, false], [true, true], [false, true], [false, false]]) {
        const sensor = sensorFixture();
        sensor.status.smokeTriggered = smoke;
        sensor.status.coTriggered = co;
        subscriptions[0].callback(sensor);
        assertDetection(accessory, smoke, co);
    }
});

test('battery, tamper and malfunction are initially reported and subsequently cleared on both services', async () => {
    const sensor = sensorFixture();
    sensor.flags.lowBattery = sensor.status.tamper = sensor.status.malfunction = true;
    const { accessory, subscriptions } = await combinedContext(sensor);
    const { Service, Characteristic: C } = hap;
    for (const active of [true, false]) {
        if (!active) subscriptions[0].callback(sensorFixture());
        for (const type of [Service.SmokeSensor, Service.CarbonMonoxideSensor]) {
            const service = accessory.getService(type);
            assert.equal(service.getCharacteristic(C.StatusLowBattery).value,
                active ? C.StatusLowBattery.BATTERY_LEVEL_LOW : C.StatusLowBattery.BATTERY_LEVEL_NORMAL);
            assert.equal(service.getCharacteristic(C.StatusTampered).value,
                active ? C.StatusTampered.TAMPERED : C.StatusTampered.NOT_TAMPERED);
            assert.equal(service.getCharacteristic(C.StatusFault).value,
                active ? C.StatusFault.GENERAL_FAULT : C.StatusFault.NO_FAULT);
        }
    }
});

test('HomeKit reads return cached state without fetching sensors and respect rate limiting', async () => {
    const { accessory, simplisafe } = await combinedContext();
    simplisafe.getSensors = async () => { throw new Error('cached reads must not fetch'); };
    for (const [service, characteristic] of [
        [hap.Service.SmokeSensor, hap.Characteristic.SmokeDetected],
        [hap.Service.CarbonMonoxideSensor, hap.Characteristic.CarbonMonoxideDetected],
        [hap.Service.SmokeSensor, hap.Characteristic.StatusLowBattery],
        [hap.Service.CarbonMonoxideSensor, hap.Characteristic.StatusTampered],
        [hap.Service.CarbonMonoxideSensor, hap.Characteristic.StatusFault],
    ]) {
        const field = accessory.getService(service).getCharacteristic(characteristic);
        await new Promise((resolve, reject) => field.emit('get', (error, value) => {
            if (error) return reject(error);
            assert.equal(value, field.value);
            resolve();
        }));
    }
    simplisafe.isBlocked = true;
    simplisafe.nextAttempt = Date.now() + 60000;
    await new Promise(resolve => accessory.getService(hap.Service.SmokeSensor)
        .getCharacteristic(hap.Characteristic.SmokeDetected).emit('get', error => {
            assert.match(error.message, /rate limited/);
            resolve();
        }));
});

test('pre-alarm alone does not report smoke or CO', async () => {
    const sensor = sensorFixture();
    sensor.status.preSmokeAlarm = true;
    const { accessory } = await combinedContext(sensor);
    assertDetection(accessory, false, false);
});

test('forced reads use the requested smoke, CO, tamper or malfunction field', async () => {
    const sensor = sensorFixture();
    const { device } = await combinedContext(sensor);
    sensor.status.smokeTriggered = true;
    sensor.status.coTriggered = false;
    sensor.status.tamper = true;
    sensor.status.malfunction = true;
    for (const [parameter, expected] of [
        ['smokeTriggered', hap.Characteristic.SmokeDetected.SMOKE_DETECTED],
        ['coTriggered', hap.Characteristic.CarbonMonoxideDetected.CO_LEVELS_NORMAL],
        ['tamper', hap.Characteristic.StatusTampered.TAMPERED],
        ['malfunction', hap.Characteristic.StatusFault.GENERAL_FAULT],
    ]) {
        const value = await new Promise((resolve, reject) => device.getState((error, value) => {
            if (error) return reject(error);
            resolve(value);
        }, parameter, true));
        assert.equal(value, expected);
    }
    sensor.status.smokeTriggered = false;
    sensor.status.coTriggered = true;
    for (const [parameter, expected] of [['smokeTriggered', 0], ['coTriggered', 1]]) {
        const value = await new Promise((resolve, reject) => device.getState((error, value) => {
            if (error) return reject(error);
            resolve(value);
        }, parameter, true));
        assert.equal(value, expected);
    }
});

test('partial updates and failed refreshes do not clear a known detection state', async () => {
    const sensor = sensorFixture();
    sensor.status.smokeTriggered = true;
    sensor.status.coTriggered = true;
    const { accessory, device, subscriptions, simplisafe, errors } = await combinedContext(sensor);
    subscriptions[0].callback({ flags: { lowBattery: true } });
    assertDetection(accessory, true, true);
    simplisafe.getSensors = async () => [];
    await device.refreshState();
    assertDetection(accessory, true, true);
    assert.ok(errors.length > 0);
});

test('reachability follows offline state and missing sensors', async () => {
    const sensor = sensorFixture();
    const { device, simplisafe } = await combinedContext(sensor);
    assert.equal(await device.updateReachability(), true);
    sensor.flags.offline = true;
    assert.equal(await device.updateReachability(), false);
    sensor.flags.offline = false;
    assert.equal(await device.updateReachability(), true);
    simplisafe.getSensors = async () => [];
    assert.equal(await device.updateReachability(), false);
});

test('restoring a cached combined accessory retains its identity and both services without registering another', async () => {
    const original = await combinedContext();
    const accessory = hap.Accessory.deserialize(hap.Accessory.serialize(original.accessory));
    assert.equal(accessory.UUID, original.accessory.UUID);
    const { platform, registrations } = discoveryContext([sensorFixture()]);
    platform.initialLoad = platform.discoverSimpliSafeDevices();
    platform.configureAccessory(accessory);
    await Promise.all(platform.cachedAccessoryConfig);
    platform.createNewPlatformAccessories();
    assert.equal(platform.accessories.find(a => a.UUID === accessory.UUID), accessory);
    assert.equal(registrations.length, 0);
    assert.equal(accessory.services.filter(s => s.UUID === hap.Service.SmokeSensor.UUID).length, 1);
    assert.equal(accessory.services.filter(s => s.UUID === hap.Service.CarbonMonoxideSensor.UUID).length, 1);
    assert.equal(accessory.getService(hap.Service.SmokeSensor).getCharacteristic(hap.Characteristic.Name).value,
        'Test Smoke and CO Smoke');
    assert.equal(accessory.getService(hap.Service.CarbonMonoxideSensor).getCharacteristic(hap.Characteristic.Name).value,
        'Test Smoke and CO CO');
});

test('restoring a cached detector preserves custom configured service names', async () => {
    const original = await combinedContext();
    original.accessory.getService(hap.Service.SmokeSensor)
        .setCharacteristic(hap.Characteristic.ConfiguredName, 'Custom Smoke');
    original.accessory.getService(hap.Service.CarbonMonoxideSensor)
        .setCharacteristic(hap.Characteristic.ConfiguredName, 'Custom CO');
    const accessory = hap.Accessory.deserialize(hap.Accessory.serialize(original.accessory));
    const { platform } = discoveryContext([sensorFixture()]);
    platform.initialLoad = platform.discoverSimpliSafeDevices();
    platform.configureAccessory(accessory);
    await Promise.all(platform.cachedAccessoryConfig);
    assert.equal(accessory.getService(hap.Service.SmokeSensor).getCharacteristic(hap.Characteristic.ConfiguredName).value,
        'Custom Smoke');
    assert.equal(accessory.getService(hap.Service.CarbonMonoxideSensor).getCharacteristic(hap.Characteristic.ConfiguredName).value,
        'Custom CO');
});

test('standalone type-7 and type-8 detectors retain their legacy triggered behavior', async () => {
    const sensors = [sensorFixture({ serial: 'test-co', type: 7 }), sensorFixture({ serial: 'test-smoke', type: 8 })];
    for (const sensor of sensors) sensor.status.triggered = true;
    const { platform, registrations, subscriptions } = discoveryContext(sensors);
    await platform.discoverSimpliSafeDevices();
    platform.createNewPlatformAccessories();
    for (const device of platform.devices) await device.refreshState();
    const co = registrations.find(a => a.UUID === hap.uuid.generate('test-co'));
    const smoke = registrations.find(a => a.UUID === hap.uuid.generate('test-smoke'));
    assert.equal(co.getService(hap.Service.SmokeSensor), undefined);
    assert.equal(smoke.getService(hap.Service.CarbonMonoxideSensor), undefined);
    assert.equal(co.getService(hap.Service.CarbonMonoxideSensor).getCharacteristic(hap.Characteristic.CarbonMonoxideDetected).value, 1);
    assert.equal(smoke.getService(hap.Service.SmokeSensor).getCharacteristic(hap.Characteristic.SmokeDetected).value, 1);
    for (let i = 0; i < sensors.length; i++) {
        sensors[i].status.triggered = false;
        subscriptions[i].callback(sensors[i]);
    }
    assert.equal(co.getService(hap.Service.CarbonMonoxideSensor).getCharacteristic(hap.Characteristic.CarbonMonoxideDetected).value, 0);
    assert.equal(smoke.getService(hap.Service.SmokeSensor).getCharacteristic(hap.Characteristic.SmokeDetected).value, 0);
});

test('excluded combined sensors stay excluded and unknown types still warn', async () => {
    const { platform, warnings, subscriptions } = discoveryContext([
        sensorFixture(), sensorFixture({ serial: 'test-unknown', name: 'Unknown sensor', type: 999 }),
    ], ['test-combined-1']);
    await platform.discoverSimpliSafeDevices();
    assert.equal(platform.devices.length, 0);
    assert.equal(subscriptions.length, 0);
    assert.ok(warnings.some(args => args[0] === 'Sensor not (yet) supported: Unknown sensor'));
    assert.ok(!warnings.some(args => typeof args[0] === 'string' && args[0].includes('Test Smoke and CO')));
});
