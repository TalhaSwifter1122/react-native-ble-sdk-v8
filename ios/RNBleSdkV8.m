//
//  RNBleSdkV8.m
//  react-native-ble-sdk-v8
//
//  Bridges BleSDK_V8 to React Native.
//
//  ARCHITECTURE
//  ────────────
//  1. NewBle       — manages CoreBluetooth scanning / connecting / raw data I/O
//  2. BleSDK_V8    — parses raw BLE bytes into DeviceData_V8 (type + dicData)
//  3. THIS FILE    — intercepts every DeviceData_V8 result, applies configurable
//                    numeric transforms, then emits a JS event with the final values.
//
//  TRANSFORM CONFIG (set from JS via setTransformConfig)
//  ─────────────────────────────────────────────────────
//  spo2Offset           – added to every SpO2 percentage value
//  heartRateOffset      – added to every heart-rate bpm value
//  temperatureOffset    – added to every temperature reading
//  awakeDurationOffset  – added to awake-time minutes in sleep records
//  totalSleepTimeOffset – added to totalSleepTime minutes in sleep records
//  hrvOffset            – added to every HRV value
//  stepsOffset          – added to step counts
//

#import "RNBleSdkV8.h"

// BLE UUIDs for the V8/JCVital device
static NSString *const kServiceUUID   = @"FFF0";
static NSString *const kSendCharUUID  = @"FFF6";
static NSString *const kDefaultUploadBaseUrl = @"http://167.172.132.179:5000";
static NSString *const kDefaultUploadEndpoint = @"/JC_band_data_dump";
static NSString *const kDefaultUploadAuthToken = @"Bearer YOUR_TOKEN";
static NSString *const kDefaultUploadDeviceId = @"test-device-001";
static const NSTimeInterval kDefaultUploadTimeoutMs = 30000.0;
static const NSInteger kDefaultUploadRetryCount = 0;

// Optional name filter set from JS — nil means accept all devices
static NSString *_nameFilter = nil;
// UUID of the device the JS layer wants to auto-connect to after scan
static NSString *_pendingConnectUUID = nil;

// ─────────────────────────────────────────────────────────────────────────────
@interface V8Command : NSObject
@property(nonatomic, copy) NSString *requestId;
@property(nonatomic, copy) NSData *(^build)(void);
@property(nonatomic) NSInteger type;
@property(nonatomic) NSUInteger records;
@property(nonatomic) NSUInteger packets;
@property(nonatomic) BOOL history;
@property(nonatomic) int mode;
@property(nonatomic) uint8_t opcode;
@property(nonatomic) NSTimeInterval timeoutMs;
@property(nonatomic, copy) NSString *sessionId;
@property(nonatomic) BOOL managedUpload;
@property(nonatomic) NSUInteger responseGeneration;
@property(nonatomic) BOOL acknowledged;
@property(nonatomic, copy) NSString *historyStatus;
@end

@implementation V8Command
@end

static NSString *V8HistoryKey(NSInteger type) {
    switch (type) {
        case 25: return @"arrayTotalActivityData";
        case 26: return @"arrayDetailActivityData";
        case 27: return @"arrayDetailSleepData";
        case 28: return @"arrayContinuousHR";
        case 29: return @"arraySingleHR";
        case 30: return @"arrayActivityModeData";
        case 41: return @"arrayHRVData";
        case 45: return @"arrayAutomaticSpo2Data";
        case 46: return @"arrayManualSpo2Data";
        case 48: return @"arrayTemperatureData";
        case 81: return @"arrayDetailSleepAndActivityData";
        case 82: return @"arrayPPIData";
        default: return nil;
    }
}

// The bundled V8 parser sets dataEnd on non-aligned lengths, even when
// there is no terminal marker. Validate the opcode/FF trailer independently.
static BOOL V8HistoryTerminalFrame(NSInteger type, NSData *frame, NSUInteger records) {
    if (frame.length < 2) return NO;
    const uint8_t *bytes = frame.bytes;
    NSUInteger length = frame.length - 2;
    if (bytes[length] != bytes[0] || bytes[length + 1] != 0xff) return NO;
    if (records == 0) return length == 0;
    switch (type) {
        case 25: return length == 27 * records;
        case 26: return length == 25 * records;
        case 27: return length == 34 * records || length == 130 * records;
        case 81: return length == 130 * records;
        case 28: return length == 24 * records;
        case 29: case 45: case 46: return length == 10 * records;
        case 30: return length == 25 * records || length == 26 * records;
        case 41: return length == 15 * records;
        case 48: return length == 11 * records;
        case 82: return length == 123 * records;
        default: return NO;
    }
}

@interface RNBleSdkV8 () <NSURLSessionTaskDelegate>
@end

@implementation RNBleSdkV8
{
    // ── Transform offsets ────────────────────────────────────────────────────
    NSInteger _spo2Offset;
    NSInteger _heartRateOffset;
    double    _temperatureOffset;
    NSInteger _awakeDurationOffset;
    NSInteger _totalSleepTimeOffset;
    NSInteger _hrvOffset;
    NSInteger _stepsOffset;

    // Track currently connected device so JS can distinguish payload source.
    NSString *_activeDeviceUUID;

    // Server-upload config (native-side, no RN fetch needed).
    BOOL _autoUploadEnabled;
    BOOL _rawPacketLoggingEnabled;
    NSString *_uploadBaseUrl;
    NSString *_uploadAuthToken;
    NSString *_uploadDeviceId;
    NSString *_uploadEndpoint;
    NSTimeInterval _uploadTimeoutMs;
    NSInteger _uploadRetryCount;
    NSUInteger _pendingUploads;
    NSUInteger _activeUploads;
    NSMutableArray<dispatch_block_t> *_uploadJobs;
    NSMutableArray<V8Command *> *_commands;
    V8Command *_activeCommand;
    NSString *_historySessionId;
    NSInteger _historySessionType;
    uint8_t _historySessionOpcode;
    BOOL _continuationReady;
    BOOL _historyCursorOpen;
    NSMutableDictionary<NSString *, NSNumber *> *_diagnostics;
    BOOL _commandLinkReady;
    NSString *_observedFirmware;
}

RCT_EXPORT_MODULE(RNBleSdkV8);

// ─────────────────────────────────────────────────────────────────────────────
#pragma mark - RCTEventEmitter

- (NSArray<NSString *> *)supportedEvents {
    return @[
        @"BleDeviceFound",
        @"BleConnected",
        @"BleDisconnected",
        @"BleConnectFailed",
        @"BleData",
        @"BleRawPacket",
        @"BlePowerStateChanged",
        @"BleUploadStatus",
        @"BleCommandStatus",
        @"BleHistoryStatus",
        @"BleSdkDiagnostic",
    ];
}

+ (BOOL)requiresMainQueueSetup { return YES; }
- (dispatch_queue_t)methodQueue { return dispatch_get_main_queue(); }

// Initialize CBCentralManager at module-load time, exactly like the vendor
// demo app does in AppDelegate. This gives the manager enough time to reach
// the poweredOn state before the user ever calls startScan from JS.
- (instancetype)init {
    if (self = [super init]) {
        _commands = [NSMutableArray array];
        _uploadJobs = [NSMutableArray array];
        _diagnostics = [NSMutableDictionary dictionary];
        _autoUploadEnabled = NO;
        _rawPacketLoggingEnabled = NO;
        _uploadBaseUrl = kDefaultUploadBaseUrl;
        _uploadAuthToken = kDefaultUploadAuthToken;
        _uploadDeviceId = kDefaultUploadDeviceId;
        _uploadEndpoint = kDefaultUploadEndpoint;
        _uploadTimeoutMs = kDefaultUploadTimeoutMs;
        _uploadRetryCount = kDefaultUploadRetryCount;

        dispatch_async(dispatch_get_main_queue(), ^{
            [NewBle sharedManager].delegate = self;
            [[NewBle sharedManager] SetUpCentralManager];
        });
    }
    return self;
}

// ─────────────────────────────────────────────────────────────────────────────
#pragma mark - Transform config

/**
 * Called from JavaScript to set value offsets applied before emitting data.
 * Example JS call:
 *   BleSdkV8.setTransformConfig({ spo2Offset: 2, awakeDurationOffset: -5 });
 */
RCT_EXPORT_METHOD(setTransformConfig:(NSDictionary *)config) {
    _spo2Offset           = [config[@"spo2Offset"]           integerValue];
    _heartRateOffset      = [config[@"heartRateOffset"]      integerValue];
    _temperatureOffset    = [config[@"temperatureOffset"]    doubleValue];
    _awakeDurationOffset  = [config[@"awakeDurationOffset"]  integerValue];
    _totalSleepTimeOffset = [config[@"totalSleepTimeOffset"] integerValue];
    _hrvOffset            = [config[@"hrvOffset"]            integerValue];
    _stepsOffset          = [config[@"stepsOffset"]          integerValue];
}

RCT_EXPORT_METHOD(setRawPacketLoggingEnabled:(BOOL)enabled) {
    _rawPacketLoggingEnabled = enabled;
}

// ─────────────────────────────────────────────────────────────────────────────
#pragma mark - Scanning

/**
 * startScan — discovers ALL nearby BLE devices (no service-UUID filter).
 * The JCVital / V8 band does not broadcast its service UUID in advertisement
 * packets, so filtering by UUID hides it. We scan with nil and let JS filter
 * by device name if needed.
 *
 * Optional JS parameter: nameFilter (e.g. "JCVital" or "V8")
 * Only devices whose name CONTAINS the filter string are emitted to JS.
 */
RCT_EXPORT_METHOD(startScan:(nullable NSString *)nameFilter) {
    _nameFilter = (nameFilter && nameFilter.length > 0) ? nameFilter : nil;
    _pendingConnectUUID = nil;
    dispatch_async(dispatch_get_main_queue(), ^{
        // SetUpCentralManager is guarded — safe to call; creates manager only once
        [NewBle sharedManager].delegate = self;
        [[NewBle sharedManager] SetUpCentralManager];
        [self emitAlreadyConnectedPeripherals];
        // startScanningWithServices defers automatically if not yet poweredOn
        [[NewBle sharedManager] startScanningWithServices:nil];
    });
}

RCT_EXPORT_METHOD(stopScan) {
    dispatch_async(dispatch_get_main_queue(), ^{
        [[NewBle sharedManager] Stopscan];
    });
}

// ─────────────────────────────────────────────────────────────────────────────
#pragma mark - Connection

RCT_EXPORT_METHOD(connect:(NSString *)peripheralUUID) {
    dispatch_async(dispatch_get_main_queue(), ^{
        [NewBle sharedManager].delegate = self;
        if (![_activeDeviceUUID isEqualToString:peripheralUUID]) {
            _commandLinkReady = NO;
            _observedFirmware = nil;
            [self abortCommands:@"DEVICE_CHANGED"];
        }

        // 1. Check if the peripheral is already known to CoreBluetooth
        NSUUID *uuid = [[NSUUID alloc] initWithUUIDString:peripheralUUID];
        if (uuid) {
            NSArray *known = [[NewBle sharedManager].CentralManage
                retrievePeripheralsWithIdentifiers:@[uuid]];
            if (known.count > 0) {
                [[NewBle sharedManager] connectDevice:known.firstObject];
                return;
            }
        }

        // 2. Not yet known — start a nil-filter scan and auto-connect when found
        _pendingConnectUUID = peripheralUUID;
        [[NewBle sharedManager] startScanningWithServices:nil];
    });
}

RCT_EXPORT_METHOD(disconnect) {
    dispatch_async(dispatch_get_main_queue(), ^{
        _commandLinkReady = NO;
        [self abortCommands:@"DISCONNECTED"];
        // Stop any pending auto-connect scan initiated by connect(UUID).
        _pendingConnectUUID = nil;
        [[NewBle sharedManager] Stopscan];
        [[NewBle sharedManager] Disconnect];
    });
}

// ─────────────────────────────────────────────────────────────────────────────
#pragma mark - SDK command helpers

- (void)count:(NSString *)key amount:(NSUInteger)amount {
    _diagnostics[key] = @([_diagnostics[key] unsignedIntegerValue] + amount);
}

- (void)diagnostic:(NSString *)reason {
    [self sendEventWithName:@"BleSdkDiagnostic" body:@{
        @"platform": @"ios", @"reason": reason, @"counters": [_diagnostics copy]
    }];
}

RCT_EXPORT_METHOD(getSyncDiagnostics:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject) {
    resolve([_diagnostics copy]);
}

RCT_EXPORT_METHOD(getObservedFirmwareVersion:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject) {
    resolve(_observedFirmware ?: (id)[NSNull null]);
}

RCT_EXPORT_METHOD(recordHistoryRetry) {
    [self count:@"historyRetries" amount:1];
    [self diagnostic:@"COMMAND_QUEUE_RETRY"];
}

RCT_EXPORT_METHOD(resetSyncDiagnostics) {
    [_diagnostics removeAllObjects];
}

- (void)command:(V8Command *)command status:(NSString *)status {
    [self sendEventWithName:@"BleCommandStatus" body:@{
        @"requestId": command.requestId, @"dataType": @(command.type), @"status": status
    }];
}

- (void)history:(V8Command *)command status:(NSString *)status reason:(NSString *)reason {
    [self count:@"historyTerminalEvents" amount:1];
    [self sendEventWithName:@"BleHistoryStatus" body:@{
        @"requestId": command.requestId, @"dataType": @(command.type), @"status": status,
        @"reason": reason ?: (id)[NSNull null], @"records": @(command.records),
        @"packets": @(command.packets), @"uuid": _activeDeviceUUID ?: @"",
        @"sessionId": command.sessionId ?: (id)[NSNull null]
    }];
}

- (void)failCommand:(V8Command *)command reason:(NSString *)reason {
    [self command:command status:@"FAILED"];
    if (command.type >= 0) [self history:command status:@"FAILED" reason:reason];
}

- (void)abortCommands:(NSString *)reason {
    if (_activeCommand) [self failCommand:_activeCommand reason:reason];
    _activeCommand = nil;
    _historySessionId = nil;
    _continuationReady = NO;
    _historyCursorOpen = NO;
    for (V8Command *command in _commands) [self failCommand:command reason:reason];
    [_commands removeAllObjects];
}

- (void)interruptLink:(NSString *)reason {
    _commandLinkReady = NO;
    [self diagnostic:reason];
    [self abortCommands:reason];
    [[NewBle sharedManager] Disconnect];
}

- (void)finishPage:(V8Command *)command {
    if (command != _activeCommand || !command.acknowledged || !command.historyStatus) return;
    _activeCommand = nil;
    if (command.sessionId) {
        _continuationReady = [command.historyStatus isEqualToString:@"MORE_DATA"];
        _historyCursorOpen = _continuationReady;
    }
    [self history:command status:command.historyStatus reason:nil];
    [self flushCommands];
}

- (void)schedulePageEnd:(V8Command *)command {
    if (!command.acknowledged || !command.historyStatus || [command.historyStatus isEqualToString:@"UNKNOWN"]) return;
    NSUInteger generation = command.responseGeneration;
    int64_t delay = [command.historyStatus isEqualToString:@"MORE_DATA"] ? 750 * NSEC_PER_MSEC : 0;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, delay), dispatch_get_main_queue(), ^{
        if (generation == command.responseGeneration) [self finishPage:command];
    });
}

- (void)flushCommands {
    if (!_commandLinkReady || _activeCommand || _commands.count == 0) return;
    V8Command *command = _commands.firstObject;
    [_commands removeObjectAtIndex:0];
    _activeCommand = command;
    NewBle *transport = [NewBle sharedManager];
    NSData *bytes = nil;
    @try {
        bytes = command.build();
    } @catch (NSException *exception) {
        [self interruptLink:@"COMMAND_BUILD_FAILED"];
        return;
    }
    if (bytes.length == 0) {
        [self interruptLink:@"COMMAND_UNAVAILABLE"];
        return;
    }
    command.opcode = ((const uint8_t *)bytes.bytes)[0];
    if (command.sessionId) {
        _historySessionOpcode = command.opcode;
        _historyCursorOpen = YES;
    }
    if (![transport writeValue:kServiceUUID characteristicUUID:kSendCharUUID p:transport.activityPeripheral data:bytes]) {
        [self interruptLink:@"WRITE_SUBMISSION_FAILED"];
        return;
    }
    [self command:command status:@"WRITE_SUBMITTED"];
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 6 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        if (self->_activeCommand != command || command.acknowledged) return;
        [self count:@"timeouts" amount:1];
        [self interruptLink:@"WRITE_TIMEOUT"];
    });
    if (command.type >= 0) {
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)((command.timeoutMs ?: 15000) * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
            if (self->_activeCommand != command) return;
            [self count:@"timeouts" amount:1];
            [self interruptLink:@"HISTORY_TIMEOUT"];
        });
    }
}

- (void)enqueue:(V8Command *)command {
    if (!_commandLinkReady || _commands.count >= 64) {
        [self failCommand:command reason:_commandLinkReady ? @"COMMAND_QUEUE_FULL" : @"DISCONNECTED"];
        return;
    }
    if (command.history && ![self reserveHistory:command]) {
        [self failCommand:command reason:@"HISTORY_CURSOR_BUSY"];
        return;
    }
    if (command.sessionId) _continuationReady = NO;
    [_commands addObject:command];
    [self command:command status:@"QUEUED"];
    [self flushCommands];
}

- (void)sendData:(NSData *)data {
    [self sendCommandWithBuilder:^NSData *{ return data; }];
}

- (void)sendCommandWithBuilder:(NSData *(^)(void))build {
    V8Command *command = [V8Command new];
    command.requestId = [NSUUID UUID].UUIDString;
    command.type = -1;
    command.build = build;
    [self enqueue:command];
}

- (void)commandWriteCompleted:(CBPeripheral *)peripheral error:(NSError *)error {
    V8Command *command = _activeCommand;
    if (peripheral != [NewBle sharedManager].activityPeripheral || !command) return;
    if (error) {
        [self interruptLink:@"WRITE_FAILED"];
        return;
    }
    command.acknowledged = YES;
    [self command:command status:@"WRITE_ACKNOWLEDGED"];
    if (command.type < 0) {
        _activeCommand = nil;
        [self flushCommands];
    } else {
        [self schedulePageEnd:command];
    }
}

- (void)notificationFailed:(CBPeripheral *)peripheral {
    if (peripheral != [NewBle sharedManager].activityPeripheral) return;
    [self count:@"droppedPackets" amount:1];
    [self interruptLink:@"NOTIFICATION_FAILED"];
}

/** Convert an ISO8601 string (from JS) to NSDate, or nil. */
- (nullable NSDate *)dateFromISOString:(nullable NSString *)iso {
    if (!iso || [iso isEqual:[NSNull null]]) return nil;
    NSISO8601DateFormatter *fmt = [[NSISO8601DateFormatter alloc] init];
    if (@available(iOS 11.2, *)) {
        fmt.formatOptions = NSISO8601DateFormatWithInternetDateTime | NSISO8601DateFormatWithFractionalSeconds;
        NSDate *date = [fmt dateFromString:iso];
        if (date) return date;
    }
    NSRange fraction = [iso rangeOfString:@"."];
    if (fraction.location != NSNotFound && [iso hasSuffix:@"Z"]) {
        iso = [[iso substringToIndex:fraction.location] stringByAppendingString:@"Z"];
    }
    fmt.formatOptions = NSISO8601DateFormatWithInternetDateTime;
    return [fmt dateFromString:iso];
}

// ─────────────────────────────────────────────────────────────────────────────
#pragma mark - Exported commands

RCT_EXPORT_METHOD(getDeviceTime) {
    [self sendData:[[BleSDK_V8 sharedManager] GetDeviceTime]];
}

RCT_EXPORT_METHOD(getPersonalInfo) {
    [self sendData:[[BleSDK_V8 sharedManager] GetPersonalInfo]];
}

RCT_EXPORT_METHOD(getBatteryLevel) {
    [self sendData:[[BleSDK_V8 sharedManager] GetDeviceBatteryLevel]];
}

RCT_EXPORT_METHOD(getDeviceVersion) {
    [self sendData:[[BleSDK_V8 sharedManager] GetDeviceVersion]];
}

RCT_EXPORT_METHOD(getStepGoal) {
    [self sendData:[[BleSDK_V8 sharedManager] GetStepGoal]];
}

RCT_EXPORT_METHOD(getMacAddress) {
    [self sendData:[[BleSDK_V8 sharedManager] GetDeviceMacAddress]];
}

- (NSData *)historyBytes:(NSInteger)type mode:(int)mode date:(NSDate *)date {
    BleSDK_V8 *sdk = [BleSDK_V8 sharedManager];
    switch (type) {
        case 27: return [sdk GetDetailSleepDataWithMode:mode withStartDate:date];
        case 81: return [sdk getSleepDetailsAndActivityWithMode:mode withStartDate:date];
        case 25: return [sdk GetTotalActivityDataWithMode:mode withStartDate:date];
        case 26: return [sdk GetDetailActivityDataWithMode:mode withStartDate:date];
        case 28: return [sdk GetContinuousHRDataWithMode:mode withStartDate:date];
        case 29: return [sdk GetSingleHRDataWithMode:mode withStartDate:date];
        case 45: return [sdk GetAutomaticSpo2DataWithMode:mode withStartDate:date];
        case 46: return [sdk GetManualSpo2DataWithMode:mode withStartDate:date];
        case 48: return [sdk GetTemperatureDataWithMode:mode withStartDate:date];
        case 41: return [sdk GetHRVDataWithMode:mode withStartDate:date];
        case 82: return [sdk GetPPIDataWithMode:mode withStartDate:date];
        case 30: return [sdk GetActivityModeDataWithMode:mode withStartDate:date needMETS:YES];
        default: return nil;
    }
}

- (BOOL)reserveHistory:(V8Command *)command {
    if (!command.sessionId) return _historySessionId == nil;
    if (command.mode == 2) {
        return [_historySessionId isEqualToString:command.sessionId] &&
            _historySessionType == command.type && _continuationReady;
    }
    if (_historySessionId || _activeCommand.history) return NO;
    for (V8Command *queued in _commands) if (queued.history) return NO;
    _historySessionId = [command.sessionId copy];
    _historySessionType = command.type;
    return YES;
}

- (void)enqueueHistory:(NSInteger)type mode:(int)mode date:(NSString *)iso requestId:(NSString *)requestId
             sessionId:(NSString *)sessionId timeoutMs:(double)timeoutMs managedUpload:(BOOL)managedUpload {
    V8Command *command = [V8Command new];
    command.requestId = requestId ?: [NSUUID UUID].UUIDString;
    command.type = mode == 0x99 ? -1 : type;
    command.history = YES;
    command.mode = mode;
    command.sessionId = sessionId;
    command.timeoutMs = MAX(1, MIN(120000, timeoutMs));
    command.managedUpload = managedUpload;
    __weak typeof(self) weakSelf = self;
    command.build = ^NSData *{
        return [weakSelf historyBytes:type mode:mode date:[weakSelf dateFromISOString:iso]];
    };
    [self enqueue:command];
}

- (void)enqueueHistory:(NSInteger)type mode:(int)mode date:(NSString *)iso requestId:(NSString *)requestId {
    [self enqueueHistory:type mode:mode date:iso requestId:requestId sessionId:nil timeoutMs:15000 managedUpload:NO];
}

RCT_EXPORT_METHOD(requestManagedHistoryPage:(int)type mode:(int)mode date:(NSString *)iso
                  requestId:(NSString *)requestId sessionId:(NSString *)sessionId
                  timeoutMs:(double)timeoutMs managedUpload:(BOOL)managedUpload) {
    if ((mode != 0 && mode != 2) || !V8HistoryKey(type) || !sessionId.length || !requestId.length) {
        V8Command *command = [V8Command new];
        command.type = type;
        command.requestId = requestId ?: [NSUUID UUID].UUIDString;
        [self failCommand:command reason:@"INVALID_HISTORY_REQUEST"];
        return;
    }
    [self enqueueHistory:type mode:mode date:iso requestId:requestId sessionId:sessionId
               timeoutMs:timeoutMs managedUpload:managedUpload];
}

RCT_EXPORT_METHOD(releaseHistorySession:(NSString *)sessionId) {
    if (![_historySessionId isEqualToString:sessionId]) return;
    if (_historyCursorOpen || [_activeCommand.sessionId isEqualToString:sessionId]) {
        [self interruptLink:@"INCOMPLETE_HISTORY_RELEASED"];
    } else {
        _historySessionId = nil;
    }
}

RCT_EXPORT_METHOD(requestHistoryPage:(int)type mode:(int)mode date:(NSString *)iso requestId:(NSString *)requestId) {
    if ((mode != 0 && mode != 2) || !V8HistoryKey(type)) {
        V8Command *command = [V8Command new];
        command.type = type;
        command.requestId = requestId ?: [NSUUID UUID].UUIDString;
        [self failCommand:command reason:@"INVALID_HISTORY_REQUEST"];
        return;
    }
    [self enqueueHistory:type mode:mode date:iso requestId:requestId];
}

RCT_EXPORT_METHOD(cancelHistoryRequest:(NSString *)requestId) {
    if ([_activeCommand.requestId isEqualToString:requestId]) {
        [self interruptLink:@"CANCELLED"];
        return;
    }
    for (V8Command *command in [_commands copy]) {
        if (![command.requestId isEqualToString:requestId]) continue;
        [_commands removeObject:command];
        [self failCommand:command reason:@"CANCELLED"];
        break;
    }
}

RCT_EXPORT_METHOD(getMonitoringConfigurationNative:(int)type requestId:(NSString *)requestId) {
    if (type < 1 || type > 4) return;
    V8Command *command = [V8Command new];
    command.requestId = requestId;
    command.type = GetAutomaticMonitoring_V8;
    command.build = ^NSData *{ return [[BleSDK_V8 sharedManager] GetAutomaticMonitoringWithDataType:type]; };
    [self enqueue:command];
}

RCT_EXPORT_METHOD(getSleepHistory:(int)mode startDateISO:(nullable NSString *)iso) {
    [self enqueueHistory:27 mode:mode date:iso requestId:nil];
}

RCT_EXPORT_METHOD(getSleepAndActivityHistory:(int)mode startDateISO:(nullable NSString *)iso) {
    [self enqueueHistory:81 mode:mode date:iso requestId:nil];
}

RCT_EXPORT_METHOD(getContinuousHRHistory:(int)mode startDateISO:(nullable NSString *)iso) {
    [self enqueueHistory:28 mode:mode date:iso requestId:nil];
}

RCT_EXPORT_METHOD(getSingleHRHistory:(int)mode startDateISO:(nullable NSString *)iso) {
    [self enqueueHistory:29 mode:mode date:iso requestId:nil];
}

RCT_EXPORT_METHOD(getAutomaticSpo2History:(int)mode startDateISO:(nullable NSString *)iso) {
    [self enqueueHistory:45 mode:mode date:iso requestId:nil];
}

RCT_EXPORT_METHOD(getManualSpo2History:(int)mode startDateISO:(nullable NSString *)iso) {
    [self enqueueHistory:46 mode:mode date:iso requestId:nil];
}

RCT_EXPORT_METHOD(getTemperatureHistory:(int)mode startDateISO:(nullable NSString *)iso) {
    [self enqueueHistory:48 mode:mode date:iso requestId:nil];
}

RCT_EXPORT_METHOD(getHRVHistory:(int)mode startDateISO:(nullable NSString *)iso) {
    [self enqueueHistory:41 mode:mode date:iso requestId:nil];
}

RCT_EXPORT_METHOD(getPPIHistory:(int)mode startDateISO:(nullable NSString *)iso) {
    [self enqueueHistory:82 mode:mode date:iso requestId:nil];
}

RCT_EXPORT_METHOD(getTotalActivityData:(int)mode startDateISO:(nullable NSString *)iso) {
    [self enqueueHistory:25 mode:mode date:iso requestId:nil];
}

RCT_EXPORT_METHOD(getDetailActivityData:(int)mode startDateISO:(nullable NSString *)iso) {
    [self enqueueHistory:26 mode:mode date:iso requestId:nil];
}

RCT_EXPORT_METHOD(getActivityModeHistory:(int)mode startDateISO:(nullable NSString *)iso) {
    [self enqueueHistory:30 mode:mode date:iso requestId:nil];
}

RCT_EXPORT_METHOD(setRealtimeData:(int)dataType) {
    [self sendCommandWithBuilder:^NSData *{ return [[BleSDK_V8 sharedManager] RealTimeDataWithType:dataType]; }];
}

RCT_EXPORT_METHOD(ppgControl:(int)ppgMode ppgStatus:(int)ppgStatus) {
    [self sendCommandWithBuilder:^NSData *{ return [[BleSDK_V8 sharedManager] ppgWithMode:ppgMode ppgStatus:ppgStatus]; }];
}

RCT_EXPORT_METHOD(clearAllHistoryData) {
    V8Command *command = [V8Command new];
    command.requestId = [NSUUID UUID].UUIDString;
    command.type = -1;
    command.history = YES;
    command.build = ^NSData *{ return [[BleSDK_V8 sharedManager] ClearAllHistoryData]; };
    [self enqueue:command];
}

RCT_EXPORT_METHOD(configureServerUpload:(NSDictionary *)config) {
    NSString *baseUrl = [self stringOrNil:config[@"baseUrl"]];
    NSString *authToken = [self stringOrNil:config[@"authToken"]];
    NSString *deviceId = [self stringOrNil:config[@"deviceId"]];
    NSString *endpoint = [self stringOrNil:config[@"endpoint"]];
    NSNumber *timeoutMs = [self numberOrNil:config[@"timeoutMs"]];
    NSNumber *retryCount = [self numberOrNil:config[@"retryCount"]];

    if (baseUrl.length > 0) {
        _uploadBaseUrl = [self normalizedBaseURL:baseUrl];
    }
    if (authToken) {
        _uploadAuthToken = authToken;
    }
    if (deviceId) {
        _uploadDeviceId = deviceId;
    }
    if (endpoint.length > 0) {
        _uploadEndpoint = [self normalizedEndpoint:endpoint];
    }
    if (timeoutMs) {
        _uploadTimeoutMs = MAX(1000.0, [timeoutMs doubleValue]);
    }
    if (retryCount) {
        _uploadRetryCount = MAX(0, [retryCount integerValue]);
    }
}

RCT_EXPORT_METHOD(startNativeAutoUpload:(NSDictionary *)options) {
    (void)options;
    _autoUploadEnabled = YES;
}

RCT_EXPORT_METHOD(stopNativeAutoUpload) {
    _autoUploadEnabled = NO;
}

- (NSDictionary *)uploadConfiguration {
    return @{
        @"baseUrl": _uploadBaseUrl ?: @"", @"endpoint": _uploadEndpoint ?: @"",
        @"authToken": _uploadAuthToken ?: @"", @"deviceId": _uploadDeviceId ?: @"",
        @"timeoutMs": @(_uploadTimeoutMs), @"retryCount": @(_uploadRetryCount),
    };
}

RCT_EXPORT_METHOD(uploadDataNative:(NSDictionary *)blePayload) {
    [self submitUpload:blePayload endpoint:nil configuration:[self uploadConfiguration] bandPacket:YES];
}

RCT_EXPORT_METHOD(uploadToEndpointNative:(NSString *)endpoint data:(NSDictionary *)data) {
    [self submitUpload:data endpoint:endpoint configuration:[self uploadConfiguration] bandPacket:NO];
}

RCT_EXPORT_METHOD(uploadDataWithConfig:(NSDictionary *)blePayload config:(NSDictionary *)config) {
    [self submitUpload:blePayload endpoint:nil configuration:config bandPacket:YES];
}

RCT_EXPORT_METHOD(uploadToEndpointWithConfig:(NSString *)endpoint data:(NSDictionary *)data config:(NSDictionary *)config) {
    [self submitUpload:data endpoint:endpoint configuration:config bandPacket:NO];
}

// ─────────────────────────────────────────────────────────────────────────────
#pragma mark - NewBle delegate

- (void)ConnectSuccessfully {
    // Intentionally empty – wait for EnableCommunicate before notifying JS
}

- (void)CentralManagerPoweredOn {
    [self sendEventWithName:@"BlePowerStateChanged" body:@{ @"state": @"poweredOn" }];
    [self emitAlreadyConnectedPeripherals];
}

- (void)EnableCommunicate {
    NSString *uuid = [NewBle sharedManager].activityPeripheral.identifier.UUIDString ?: @"";
    NSString *name = [NewBle sharedManager].activityPeripheral.name ?: @"";
    _activeDeviceUUID = uuid;
    _commandLinkReady = YES;
    [self sendEventWithName:@"BleConnected"
                       body:@{ @"connected": @YES,
                                @"uuid":      uuid,
                                @"name":      name }];
}

- (void)Disconnect:(NSError *_Nullable)error {
    _activeDeviceUUID = nil;
    _observedFirmware = nil;
    _commandLinkReady = NO;
    [self abortCommands:@"DISCONNECTED"];
    NSMutableDictionary *body = [NSMutableDictionary dictionary];
    body[@"connected"] = @NO;
    if (error) {
        body[@"error"] = error.localizedDescription ?: @"Unknown error";
    }
    [self sendEventWithName:@"BleDisconnected" body:body];
}

- (void)ConnectFailedWithError:(nullable NSError *)error {
    [self sendEventWithName:@"BleConnectFailed"
                       body:@{ @"error": error.localizedDescription ?: @"Connection failed" }];
}

- (void)scanWithPeripheral:(CBPeripheral *)peripheral
         advertisementData:(NSDictionary<NSString *, id> *)advertisementData
                      RSSI:(NSNumber *)RSSI {

    [self emitDiscoveredPeripheral:peripheral advertisementData:advertisementData RSSI:RSSI source:@"scan"];
}

// ─────────────────────────────────────────────────────────────────────────────
#pragma mark - Discovery helpers

- (void)emitAlreadyConnectedPeripherals {
    CBCentralManager *central = [NewBle sharedManager].CentralManage;
    if (!central || central.state != CBManagerStatePoweredOn) {
        return;
    }

    NSArray<CBUUID *> *serviceUUIDs = @[[CBUUID UUIDWithString:kServiceUUID]];
    NSArray<CBPeripheral *> *connected = [central retrieveConnectedPeripheralsWithServices:serviceUUIDs];

    for (CBPeripheral *peripheral in connected) {
        [self emitDiscoveredPeripheral:peripheral
                     advertisementData:@{}
                                  RSSI:@0
                                source:@"connected"];
    }
}

- (void)emitDiscoveredPeripheral:(CBPeripheral *)peripheral
               advertisementData:(NSDictionary<NSString *, id> *)advertisementData
                            RSSI:(NSNumber *)RSSI
                          source:(NSString *)source {

    NSString *name = peripheral.name
        ?: advertisementData[CBAdvertisementDataLocalNameKey]
        ?: @"";

    // Apply name filter if set from JS
    if (_nameFilter) {
        NSRange r = [name rangeOfString:_nameFilter
                                options:NSCaseInsensitiveSearch];
        if (r.location == NSNotFound) return; // skip non-matching device
    }

    // Auto-connect if JS called connect() before the device was found
    if (_pendingConnectUUID &&
        [peripheral.identifier.UUIDString isEqualToString:_pendingConnectUUID]) {
        _pendingConnectUUID = nil;
        [[NewBle sharedManager] connectDevice:peripheral];
        return;
    }

    [self sendEventWithName:@"BleDeviceFound" body:@{
        @"uuid":  peripheral.identifier.UUIDString,
        @"name":  name,
        @"rssi":  RSSI,
        @"source": source ?: @"scan",
        @"advertisementData": @{
            @"isConnectable": advertisementData[CBAdvertisementDataIsConnectable] ?: @NO,
            @"txPowerLevel":  advertisementData[CBAdvertisementDataTxPowerLevelKey] ?: @0,
        },
    }];
}

// ─────────────────────────────────────────────────────────────────────────────
#pragma mark - Data reception + transformation

/**
 * Every raw BLE packet arrives here.
 * 1. Parse with BleSDK_V8
 * 2. Deep-copy the result dict so we can mutate it safely
 * 3. Apply numeric offsets to the relevant fields
 * 4. Emit the transformed payload to JS as a BleData event
 */
- (void)BleCommunicateWithPeripheral:(CBPeripheral *)peripheral data:(NSData *)data {
    [self count:@"rawPacketsReceived" amount:1];
    if (!_commandLinkReady || peripheral != [NewBle sharedManager].activityPeripheral || data.length == 0) {
        [self count:@"droppedPackets" amount:1];
        return;
    }
    if (_rawPacketLoggingEnabled && data.length > 0) {
        const unsigned char *bytes = data.bytes;
        NSMutableString *rawHex = [NSMutableString stringWithCapacity:data.length * 2];
        for (NSUInteger i = 0; i < data.length; i++) [rawHex appendFormat:@"%02X", bytes[i]];
        NSString *receivedAt = [self isoTimestampNow];
        [self sendEventWithName:@"BleRawPacket" body:@{
            @"uuid": peripheral.identifier.UUIDString ?: (_activeDeviceUUID ?: @""),
            @"platform": @"ios",
            @"receivedAt": receivedAt,
            @"receivedAtMs": [self epochMillisecondsNow],
            @"rawHex": rawHex,
        }];
    }
    if (_historyCursorOpen && !_activeCommand.history && ((const uint8_t *)data.bytes)[0] == _historySessionOpcode) {
        [self interruptLink:@"LATE_HISTORY_PACKET"];
        return;
    }
    @try {
        DeviceData_V8 *deviceData = [[BleSDK_V8 sharedManager] DataParsingWithData:data];
        if (!deviceData) {
            [self count:@"unparsedPackets" amount:1];
            [self diagnostic:@"PACKET_WITHOUT_PARSED_DATA"];
            return;
        }
        [self count:@"parsedPackets" amount:1];
        [self deliverDeviceData:deviceData peripheral:peripheral frame:data];
    } @catch (NSException *exception) {
        [self count:@"parserErrors" amount:1];
        [self count:@"droppedPackets" amount:1];
        [self interruptLink:@"PARSER_FAILURE"];
    }
}

- (void)deliverDeviceData:(DeviceData_V8 *)deviceData peripheral:(CBPeripheral *)peripheral frame:(NSData *)frame {
    NSString *packetTimestamp = [self isoTimestampNow];
    NSString *packetLocalTimestamp = [self localTimestampNow];
    NSNumber *packetTimestampMs = [self epochMillisecondsNow];

    // Start with a mutable copy of the parsed dictionary
    NSMutableDictionary *payload = [NSMutableDictionary dictionary];
    payload[@"dataType"] = @(deviceData.dataType);
    payload[@"dataEnd"]  = @(deviceData.dataEnd);
    payload[@"uuid"]     = peripheral.identifier.UUIDString ?: (_activeDeviceUUID ?: @"");
    payload[@"timestamp"] = packetTimestamp;
    payload[@"packetTimestamp"] = packetTimestamp;
    payload[@"receivedAt"] = packetTimestamp;
    payload[@"sensorTimestamp"] = packetTimestamp;
    payload[@"timestampMs"] = packetTimestampMs;
    payload[@"packetTimestampMs"] = packetTimestampMs;
    payload[@"sensorTimestampMs"] = packetTimestampMs;
    payload[@"collectedAt"] = packetTimestamp;
    payload[@"collectedAtLocal"] = packetLocalTimestamp;
    payload[@"collectedAtMs"] = packetTimestampMs;

    // Deep-mutable copy so we can safely replace values
    NSDictionary *dicData = deviceData.dicData;
    if (deviceData.dataType == GetDeviceVersion_V8) {
        _observedFirmware = [[self stringOrNil:dicData[@"deviceVersion"] ?: dicData[@"DeviceVersion"]] copy];
    }
    NSMutableDictionary *mutableDic = dicData
        ? [NSMutableDictionary dictionaryWithDictionary:dicData]
        : [NSMutableDictionary dictionary];
    if (deviceData.dataType == 41 && !mutableDic[@"arrayHRVData"] && mutableDic[@"arrayHrvData"]) {
        mutableDic[@"arrayHRVData"] = mutableDic[@"arrayHrvData"];
    }
    if (deviceData.dataType == 48 && !mutableDic[@"arrayTemperatureData"]) {
        id temperature = mutableDic[@"arrayAxillaryTemperatureData"] ?: mutableDic[@"arrayemperatureData"];
        if (temperature) mutableDic[@"arrayTemperatureData"] = temperature;
    }
    if (deviceData.dataType == 82 && [mutableDic[@"dicPPIData"] isKindOfClass:[NSDictionary class]]
        && !mutableDic[@"arrayPPIData"]) {
        mutableDic[@"arrayPPIData"] = @[mutableDic[@"dicPPIData"]];
    }
    if (deviceData.dataType == 30 && !mutableDic[@"arrayActivityModeData"] && mutableDic[@"arrayActivityMode"]) {
        mutableDic[@"arrayActivityModeData"] = mutableDic[@"arrayActivityMode"];
    }
    mutableDic[@"packetTimestamp"] = packetTimestamp;
    mutableDic[@"receivedAt"] = packetTimestamp;
    mutableDic[@"timestampMs"] = packetTimestampMs;
    mutableDic[@"packetTimestampMs"] = packetTimestampMs;
    mutableDic[@"collectedAt"] = packetTimestamp;
    mutableDic[@"collectedAtLocal"] = packetLocalTimestamp;
    mutableDic[@"collectedAtMs"] = packetTimestampMs;

    // ── Apply transforms based on dataType ───────────────────────────────────
    switch (deviceData.dataType) {

        // SpO2 – automatic monitoring
        case AutomaticSpo2Data_V8: {
            NSArray *arr = mutableDic[@"arrayAutomaticSpo2Data"];
            if (arr) mutableDic[@"arrayAutomaticSpo2Data"] =
                [self applyOffset:_spo2Offset toKey:@"automaticSpo2Data" inArray:arr];
            break;
        }

        // SpO2 – manual single measurement
        case ManualSpo2Data_V8: {
            NSArray *arr = mutableDic[@"arrayManualSpo2Data"];
            if (arr) mutableDic[@"arrayManualSpo2Data"] =
                [self applyOffset:_spo2Offset toKey:@"manualSpo2Data" inArray:arr];
            break;
        }

        // Continuous heart rate
        case DynamicHR_V8: {
            NSArray *arr = mutableDic[@"arrayContinuousHR"];
            if (arr) mutableDic[@"arrayContinuousHR"] =
                [self applyArrayOffset:_heartRateOffset toNestedArrayKey:@"arrayHR" inArray:arr];
            break;
        }

        // Single / spot heart rate
        case StaticHR_V8: {
            NSArray *arr = mutableDic[@"arraySingleHR"];
            if (arr) mutableDic[@"arraySingleHR"] =
                [self applyOffset:_heartRateOffset toKey:@"singleHR" inArray:arr];
            break;
        }

        // Sleep detail
        case DetailSleepData_V8: {
            NSArray *arr = mutableDic[@"arrayDetailSleepData"];
            if (arr) mutableDic[@"arrayDetailSleepData"] =
                [self transformSleepArray:arr];
            break;
        }

        // Sleep + activity combined
        case DetailSleepAndActivityData_V8: {
            NSArray *arr = mutableDic[@"arrayDetailSleepAndActivityData"];
            if (arr) mutableDic[@"arrayDetailSleepAndActivityData"] =
                [self transformSleepArray:arr];
            break;
        }

        // Temperature
        case TemperatureData_V8: {
            NSArray *arr = mutableDic[@"arrayTemperatureData"];
            if (arr) mutableDic[@"arrayTemperatureData"] =
                [self applyDoubleOffset:_temperatureOffset toKey:@"temperature" inArray:arr];
            break;
        }

        // Real-time step data
        case RealTimeStep_V8: {
            NSNumber *rawSteps = mutableDic[@"steps"]
                ?: mutableDic[@"step"]
                ?: mutableDic[@"stepCount"]
                ?: mutableDic[@"totalSteps"];
            if (rawSteps) {
                NSInteger v = [rawSteps integerValue] + _stepsOffset;
                NSNumber *normalizedSteps = @(MAX(0, v));
                // Emit common aliases so JS integrations can read any expected key.
                mutableDic[@"steps"] = normalizedSteps;
                mutableDic[@"step"] = normalizedSteps;
                mutableDic[@"stepCount"] = normalizedSteps;
                mutableDic[@"totalSteps"] = normalizedSteps;
            }

            NSNumber *rawHeartRate = mutableDic[@"heartRate"] ?: mutableDic[@"hr"];
            if (rawHeartRate) {
                NSInteger v = [rawHeartRate integerValue] + _heartRateOffset;
                NSNumber *normalizedHeartRate = @(MAX(0, v));
                mutableDic[@"heartRate"] = normalizedHeartRate;
                mutableDic[@"hr"] = normalizedHeartRate;
            }
            break;
        }

        // HRV
        case HRVData_V8: {
            NSArray *arr = mutableDic[@"arrayHRVData"];
            if (arr) mutableDic[@"arrayHRVData"] =
                [self applyOffset:_hrvOffset toKey:@"hrv" inArray:arr];
            break;
        }

        // RR / PPI interval data
        case realtimeRRIntervalData_V8:
        case realtimePPIData_V8:
        case ppiData_V8: {
            [self normalizeRRIntervalFields:mutableDic
                                  timestamp:packetTimestamp
                             localTimestamp:packetLocalTimestamp
                                timestampMs:packetTimestampMs];
            break;
        }

        // Real-time PPG packets do not include a persisted device-side time, so
        // mark when the sample packet reached the phone.
        case realtimePPGData_V8: {
            mutableDic[@"ppgTimestamp"] = packetTimestamp;
            mutableDic[@"measurementTime"] = packetTimestamp;
            mutableDic[@"ppgTimestampMs"] = packetTimestampMs;
            mutableDic[@"measurementTimeMs"] = packetTimestampMs;
            break;
        }

        default:
            break;
    }

    [self annotateHistoryDatesInData:mutableDic collectedAtMs:packetTimestampMs];
    NSString *key = V8HistoryKey(deviceData.dataType);
    BOOL autoUpload = _autoUploadEnabled;
    if (key) {
        id records = mutableDic[key];
        BOOL validRecords = [records isKindOfClass:[NSArray class]];
        if (validRecords) {
            for (id record in records) if (![record isKindOfClass:[NSDictionary class]]) validRecords = NO;
        }
        NSUInteger recordCount = validRecords ? [records count] : 0;
        [self count:@"recordsExtracted" amount:recordCount];
        V8Command *command = _activeCommand;
        const uint8_t *bytes = frame.bytes;
        BOOL acceptedEnd = deviceData.dataEnd && (!records || validRecords) &&
            V8HistoryTerminalFrame(deviceData.dataType, frame, recordCount);
        NSString *status = @"UNKNOWN";
        payload[@"vendorDataEnd"] = @(deviceData.dataEnd);
        payload[@"dataEnd"] = @(acceptedEnd);
        if (acceptedEnd) {
            status = recordCount == 0 ? @"EMPTY" : @"COMPLETED";
            if (!records) mutableDic[key] = @[];
        } else if (!deviceData.dataEnd && recordCount > 0) {
            status = @"MORE_DATA";
        } else {
            autoUpload = NO;
            payload[@"historyRejectionReason"] = deviceData.dataEnd ? @"INVALID_TERMINAL_FRAME" : @"INVALID_HISTORY_RECORDS";
        }
        if (command && command.type == deviceData.dataType && bytes[0] == command.opcode) {
            command.records += recordCount;
            command.packets++;
            if ([status isEqualToString:@"EMPTY"] && command.records > 0) status = @"COMPLETED";
            if (![command.historyStatus isEqualToString:@"COMPLETED"] && ![command.historyStatus isEqualToString:@"EMPTY"]) {
                command.historyStatus = status;
            }
            command.responseGeneration++;
            payload[@"requestId"] = command.requestId;
            if (command.managedUpload) {
                autoUpload = NO;
                payload[@"historyUploadOwner"] = @"SDK";
            } else if (autoUpload) {
                payload[@"historyUploadOwner"] = @"NATIVE";
                payload[@"clientUploadId"] = [NSString stringWithFormat:@"%@:%lu", command.requestId,
                    (unsigned long)command.packets];
            }
            [self command:command status:@"RESPONSE_RECEIVED"];
            [self schedulePageEnd:command];
        }
        payload[@"historyStatus"] = status;
    }
    if (deviceData.dataType == GetAutomaticMonitoring_V8 && _activeCommand.type == deviceData.dataType) {
        V8Command *command = _activeCommand;
        command.historyStatus = @"COMPLETED";
        command.responseGeneration++;
        payload[@"requestId"] = command.requestId;
        [self command:command status:@"RESPONSE_RECEIVED"];
        [self schedulePageEnd:command];
    }
    payload[@"data"] = mutableDic;
    [self sendEventWithName:@"BleData" body:payload];

    if (autoUpload) {
        [self submitUpload:payload endpoint:nil configuration:[self uploadConfiguration] bandPacket:YES];
    }
}

// ─────────────────────────────────────────────────────────────────────────────
#pragma mark - Transform helpers

/**
 * Returns a new array where each dict's `key` NSNumber value
 * has `offset` added to it (clamped to 0).
 */
- (NSArray *)applyOffset:(NSInteger)offset
                   toKey:(NSString *)key
                 inArray:(NSArray *)array {
    if (offset == 0) return array;
    NSMutableArray *result = [NSMutableArray arrayWithCapacity:array.count];
    for (NSDictionary *item in array) {
        NSMutableDictionary *m = [item mutableCopy];
        if (m[key]) {
            NSInteger v = [m[key] integerValue] + offset;
            m[key] = @(MAX(0, v));
        }
        [result addObject:m];
    }
    return result;
}

/** Same but for double (float) values like temperature. */
- (NSArray *)applyDoubleOffset:(double)offset
                         toKey:(NSString *)key
                       inArray:(NSArray *)array {
    if (offset == 0.0) return array;
    NSMutableArray *result = [NSMutableArray arrayWithCapacity:array.count];
    for (NSDictionary *item in array) {
        NSMutableDictionary *m = [item mutableCopy];
        if (m[key]) {
            double v = [m[key] doubleValue] + offset;
            m[key] = @(v);
        }
        [result addObject:m];
    }
    return result;
}

/**
 * For continuous HR each record has a nested `arrayHR` array of numbers.
 * Adds `offset` to every element of that inner array.
 */
- (NSArray *)applyArrayOffset:(NSInteger)offset
           toNestedArrayKey:(NSString *)key
                    inArray:(NSArray *)array {
    if (offset == 0) return array;
    NSMutableArray *result = [NSMutableArray arrayWithCapacity:array.count];
    for (NSDictionary *item in array) {
        NSMutableDictionary *m = [item mutableCopy];
        NSArray *inner = m[key];
        if (inner) {
            NSMutableArray *shiftedInner = [NSMutableArray arrayWithCapacity:inner.count];
            for (NSNumber *n in inner) {
                NSInteger v = [n integerValue] + offset;
                [shiftedInner addObject:@(MAX(0, v))];
            }
            m[key] = shiftedInner;
        }
        [result addObject:m];
    }
    return result;
}

- (NSArray<NSString *> *)rrIntervalValueKeys {
    return @[@"RRIntervalData",
             @"rrIntervalData",
             @"rrInterval",
             @"rr",
             @"RR",
             @"ppi",
             @"PPI",
             @"ppiData",
             @"PPIData",
             @"value"];
}

- (NSArray<NSString *> *)rrIntervalArrayKeys {
    return @[@"arrayPPIData",
             @"arrayPpiData",
             @"arrayPPI",
             @"arrayPpi",
             @"arrayRRIntervalData",
             @"arrayRRIntervals",
             @"arrayRRInterval",
             @"ppiData",
             @"ppi",
             @"rrData",
             @"RRIntervalData"];
}

- (NSArray<NSNumber *> *)numbersFromPPIValue:(id)value {
    if (!value || value == [NSNull null]) return @[];

    NSNumber *number = [self numberFromValue:value];
    if (number) return @[number];

    if ([value isKindOfClass:[NSArray class]]) {
        NSMutableArray *numbers = [NSMutableArray array];
        for (id item in (NSArray *)value) {
            [numbers addObjectsFromArray:[self numbersFromPPIValue:item]];
        }
        return numbers;
    }

    return @[];
}

- (nullable NSNumber *)rrIntervalNumberFromDictionary:(NSDictionary *)dict {
    if (![dict isKindOfClass:[NSDictionary class]]) return nil;

    for (NSString *key in [self rrIntervalValueKeys]) {
        NSArray<NSNumber *> *numbers = [self numbersFromPPIValue:dict[key]];
        if (numbers.count > 0) return numbers.lastObject;
    }

    return nil;
}

- (NSString *)timestampFromPPIRecord:(NSDictionary *)record fallback:(NSString *)fallback {
    if (![record isKindOfClass:[NSDictionary class]]) return fallback;

    return [self stringOrNil:record[@"date"]]
        ?: [self stringOrNil:record[@"time"]]
        ?: [self stringOrNil:record[@"measureTime"]]
        ?: [self stringOrNil:record[@"measurementTime"]]
        ?: [self stringOrNil:record[@"timestamp"]]
        ?: [self stringOrNil:record[@"packetTimestamp"]]
        ?: [self stringOrNil:record[@"receivedAt"]]
        ?: [self stringOrNil:record[@"collectedAt"]]
        ?: fallback;
}

- (void)addPPIRecordsFromValue:(id)value
                       records:(NSMutableArray *)records
                     timestamp:(NSString *)timestamp
                localTimestamp:(NSString *)localTimestamp
                   timestampMs:(NSNumber *)timestampMs {
    if (!value || value == [NSNull null]) return;

    if ([value isKindOfClass:[NSDictionary class]]) {
        NSDictionary *dict = (NSDictionary *)value;
        NSNumber *interval = [self rrIntervalNumberFromDictionary:dict];

        if (interval) {
            NSMutableDictionary *record = [NSMutableDictionary dictionaryWithDictionary:dict];
            NSString *recordTime = [self timestampFromPPIRecord:dict fallback:timestamp];

            record[@"ppi"] = interval;
            record[@"PPI"] = interval;
            record[@"rrInterval"] = interval;
            record[@"RRIntervalData"] = interval;
            record[@"measurementTime"] = recordTime;
            record[@"timestamp"] = recordTime;
            record[@"collectedAt"] = recordTime;
            record[@"collectedAtLocal"] = [self stringOrNil:dict[@"collectedAtLocal"]] ?: localTimestamp;
            record[@"collectedAtMs"] = [self numberFromValue:dict[@"collectedAtMs"]] ?: timestampMs;

            [records addObject:record];
            return;
        }

        for (NSString *key in [self rrIntervalArrayKeys]) {
            [self addPPIRecordsFromValue:dict[key]
                                 records:records
                               timestamp:timestamp
                          localTimestamp:localTimestamp
                             timestampMs:timestampMs];
        }
        return;
    }

    NSArray<NSNumber *> *numbers = [self numbersFromPPIValue:value];
    for (NSNumber *interval in numbers) {
        [records addObject:@{
            @"ppi": interval,
            @"PPI": interval,
            @"rrInterval": interval,
            @"RRIntervalData": interval,
            @"measurementTime": timestamp,
            @"timestamp": timestamp,
            @"collectedAt": timestamp,
            @"collectedAtLocal": localTimestamp,
            @"collectedAtMs": timestampMs,
        }];
    }
}

- (void)normalizeRRIntervalFields:(NSMutableDictionary *)data
                        timestamp:(NSString *)timestamp
                   localTimestamp:(NSString *)localTimestamp
                      timestampMs:(NSNumber *)timestampMs {
    NSMutableArray *records = [NSMutableArray array];

    for (NSString *key in [self rrIntervalArrayKeys]) {
        [self addPPIRecordsFromValue:data[key]
                             records:records
                           timestamp:timestamp
                      localTimestamp:localTimestamp
                           timestampMs:timestampMs];
    }

    NSNumber *rootInterval = [self rrIntervalNumberFromDictionary:data];
    if (records.count == 0 && rootInterval) {
        [records addObject:@{
            @"ppi": rootInterval,
            @"PPI": rootInterval,
            @"rrInterval": rootInterval,
            @"RRIntervalData": rootInterval,
            @"measurementTime": timestamp,
            @"timestamp": timestamp,
            @"collectedAt": timestamp,
            @"collectedAtLocal": localTimestamp,
            @"collectedAtMs": timestampMs,
        }];
    }

    if (records.count == 0) {
        // Preserve the vendor's parsed history payload if its interval field
        // uses an unrecognized shape, so it remains visible and uploadable.
        if ([data[@"arrayPPIData"] isKindOfClass:[NSArray class]]) {
            data[@"arrayRRIntervalData"] = data[@"arrayPPIData"];
        }
        return;
    }

    NSDictionary *latest = records.lastObject;
    NSNumber *interval = [self rrIntervalNumberFromDictionary:latest];
    if (!interval) return;

    data[@"rrInterval"] = interval;
    data[@"RRIntervalData"] = interval;
    data[@"ppi"] = interval;
    data[@"PPI"] = interval;
    data[@"arrayPPIData"] = records;
    data[@"arrayRRIntervalData"] = records;
    data[@"measurementTime"] = latest[@"measurementTime"] ?: timestamp;
    data[@"collectedAt"] = latest[@"collectedAt"] ?: timestamp;
    data[@"collectedAtLocal"] = latest[@"collectedAtLocal"] ?: localTimestamp;
    data[@"collectedAtMs"] = latest[@"collectedAtMs"] ?: timestampMs;
}

/**
 * Applies sleep-specific transforms:
 *   totalSleepTime  += totalSleepTimeOffset
 *   awakeDuration   += awakeDurationOffset  (computed from arraySleepQuality
 *                                            where state == 0 means awake)
 */
- (NSArray *)transformSleepArray:(NSArray *)array {
    if (_totalSleepTimeOffset == 0 && _awakeDurationOffset == 0) return array;
    NSMutableArray *result = [NSMutableArray arrayWithCapacity:array.count];
    for (NSDictionary *item in array) {
        NSMutableDictionary *m = [item mutableCopy];

        // totalSleepTime (minutes)
        if (m[@"totalSleepTime"] && _totalSleepTimeOffset != 0) {
            NSInteger v = [m[@"totalSleepTime"] integerValue] + _totalSleepTimeOffset;
            m[@"totalSleepTime"] = @(MAX(0, v));
        }

        // awakeDuration — derived field we add for convenience
        // arraySleepQuality values: 0=awake, 1=light, 2=deep, 3=REM (common encoding)
        NSArray *sleepQuality = m[@"arraySleepQuality"];
        NSInteger sleepUnitLength = [m[@"sleepUnitLength"] integerValue];
        if (sleepUnitLength <= 0) sleepUnitLength = 1;
        if (sleepQuality) {
            NSInteger awakeUnits = 0;
            for (NSNumber *state in sleepQuality) {
                if ([state integerValue] == 0) awakeUnits++;
            }
            NSInteger awakeMins = (awakeUnits * sleepUnitLength) + _awakeDurationOffset;
            m[@"awakeDurationMinutes"] = @(MAX(0, awakeMins));
        }

        [result addObject:m];
    }
    return result;
}

#pragma mark - Native upload helpers

- (NSString *)isoTimestampNow {
    NSISO8601DateFormatter *fmt = [[NSISO8601DateFormatter alloc] init];
    fmt.formatOptions = NSISO8601DateFormatWithInternetDateTime | NSISO8601DateFormatWithFractionalSeconds;
    return [fmt stringFromDate:[NSDate date]];
}

- (NSString *)localTimestampNow {
    NSDateFormatter *fmt = [[NSDateFormatter alloc] init];
    fmt.locale = [NSLocale localeWithLocaleIdentifier:@"en_US_POSIX"];
    fmt.dateFormat = @"yyyy-MM-dd HH:mm:ss.SSS ZZZZZ";
    return [fmt stringFromDate:[NSDate date]];
}

- (NSNumber *)epochMillisecondsNow {
    NSTimeInterval seconds = [[NSDate date] timeIntervalSince1970];
    return @((long long)llround(seconds * 1000.0));
}

- (nullable NSString *)stringOrNil:(id)value {
    return [value isKindOfClass:[NSString class]] ? (NSString *)value : nil;
}

- (nullable NSNumber *)numberOrNil:(id)value {
    return [value isKindOfClass:[NSNumber class]] ? (NSNumber *)value : nil;
}

- (NSString *)normalizedBaseURL:(NSString *)baseUrl {
    NSString *trimmed = [baseUrl stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    while ([trimmed hasSuffix:@"/"]) {
        trimmed = [trimmed substringToIndex:trimmed.length - 1];
    }
    return trimmed;
}

- (NSString *)normalizedEndpoint:(NSString *)endpoint {
    NSString *trimmed = [endpoint stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    if (trimmed.length == 0) return @"/";
    return [trimmed hasPrefix:@"/"] ? trimmed : [@"/" stringByAppendingString:trimmed];
}

- (NSDictionary *)buildServerBodyFromBlePayload:(NSDictionary *)blePayload deviceId:(NSString *)deviceId {
    NSNumber *dataType = [blePayload[@"dataType"] isKindOfClass:[NSNumber class]]
        ? blePayload[@"dataType"]
        : @(-1);
    NSString *uploadedAt = [self isoTimestampNow];
    NSNumber *uploadedAtMs = [self epochMillisecondsNow];
    NSString *packetTimestamp =
        [self stringOrNil:blePayload[@"packetTimestamp"]]
        ?: [self stringOrNil:blePayload[@"collectedAt"]]
        ?: [self stringOrNil:blePayload[@"sensorTimestamp"]]
        ?: [self stringOrNil:blePayload[@"receivedAt"]]
        ?: [self stringOrNil:blePayload[@"timestamp"]]
        ?: uploadedAt;
    NSNumber *packetTimestampMs =
        [self numberFromValue:blePayload[@"packetTimestampMs"]]
        ?: [self numberFromValue:blePayload[@"collectedAtMs"]]
        ?: [self numberFromValue:blePayload[@"sensorTimestampMs"]]
        ?: [self numberFromValue:blePayload[@"timestampMs"]]
        ?: uploadedAtMs;
    NSString *packetLocalTimestamp =
        [self stringOrNil:blePayload[@"collectedAtLocal"]]
        ?: [self localTimestampNow];
    NSString *dataTypeName = [self dataTypeNameFromNumber:dataType];
    NSMutableDictionary *payloadForUpload = [blePayload mutableCopy];
    [payloadForUpload removeObjectForKey:@"rawHex"];
    NSDictionary *safePayload = [self jsonSafeDictionary:payloadForUpload];
    NSDictionary *safeData = [blePayload[@"data"] isKindOfClass:[NSDictionary class]]
        ? [self jsonSafeDictionary:blePayload[@"data"]]
        : @{};
    NSDictionary *healthStatus = [self buildHealthStatusFromData:safeData dataType:dataType];
    NSDictionary *metrics = [self buildMetricsFromData:safeData];

    return @{
        @"schemaVersion": @"2.0-native",
        @"deviceId": deviceId ?: @"",
        @"bleDeviceUuid": [self stringOrNil:blePayload[@"uuid"]] ?: @"",
        @"macAddress": [self stringOrNil:blePayload[@"macAddress"]] ?: @"",
        @"timestamp": packetTimestamp,
        @"packetTimestamp": packetTimestamp,
        @"receivedAt": packetTimestamp,
        @"sensorTimestamp": packetTimestamp,
        @"timestampMs": packetTimestampMs,
        @"packetTimestampMs": packetTimestampMs,
        @"sensorTimestampMs": packetTimestampMs,
        @"collectedAt": packetTimestamp,
        @"collectedAtLocal": packetLocalTimestamp,
        @"collectedAtMs": packetTimestampMs,
        @"uploadedAt": uploadedAt,
        @"uploadedAtMs": uploadedAtMs,
        @"dataType": dataType,
        @"dataTypeName": dataTypeName,
        @"dataEnd": @([blePayload[@"dataEnd"] boolValue]),
        @"healthStatus": healthStatus,
        @"metrics": metrics,
        @"data": safeData,
        @"payload": safePayload,
    };
}

- (NSDictionary *)measurementDateValidation:(id)value collectedAtMs:(NSNumber *)collectedAtMs {
    id raw = value ?: [NSNull null];
    if (![value isKindOfClass:[NSString class]] || [(NSString *)value length] == 0) {
        return @{@"measurementDateRaw": raw, @"measurementDateValid": @NO,
                 @"measurementDateError": @"MISSING_MEASUREMENT_DATE"};
    }

    NSString *source = [(NSString *)value stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    NSRegularExpression *shape = [NSRegularExpression regularExpressionWithPattern:
        @"^(\\d{4})[./-](\\d{1,2})[./-](\\d{1,2})(?:[ T](\\d{1,2}):(\\d{1,2})(?::(\\d{1,2})(?:\\.(\\d{1,9}))?)?)?$"
        options:0 error:nil];
    NSTextCheckingResult *match = [shape firstMatchInString:source options:0 range:NSMakeRange(0, source.length)];
    NSDate *parsed = nil;
    if (match) {
        NSInteger (^component)(NSUInteger, NSInteger) = ^NSInteger(NSUInteger index, NSInteger fallback) {
            NSRange range = [match rangeAtIndex:index];
            return range.location == NSNotFound ? fallback : [[source substringWithRange:range] integerValue];
        };
        NSDateComponents *parts = [[NSDateComponents alloc] init];
        parts.year = component(1, 0);
        parts.month = component(2, 0);
        parts.day = component(3, 0);
        parts.hour = component(4, 0);
        parts.minute = component(5, 0);
        parts.second = component(6, 0);
        NSRange fractionRange = [match rangeAtIndex:7];
        if (fractionRange.location != NSNotFound) {
            NSString *fraction = [[source substringWithRange:fractionRange] stringByPaddingToLength:9
                                                                                         withString:@"0"
                                                                                    startingAtIndex:0];
            parts.nanosecond = (NSInteger)[fraction substringToIndex:9].integerValue;
        }
        NSCalendar *calendar = [[NSCalendar alloc] initWithCalendarIdentifier:NSCalendarIdentifierGregorian];
        calendar.timeZone = [NSTimeZone localTimeZone];
        if (parts.year > 0) parsed = [calendar dateFromComponents:parts];
        if (parsed) {
            NSDateComponents *roundTrip = [calendar components:NSCalendarUnitYear | NSCalendarUnitMonth |
                NSCalendarUnitDay | NSCalendarUnitHour | NSCalendarUnitMinute | NSCalendarUnitSecond fromDate:parsed];
            if (roundTrip.year != parts.year || roundTrip.month != parts.month || roundTrip.day != parts.day ||
                roundTrip.hour != parts.hour || roundTrip.minute != parts.minute || roundTrip.second != parts.second) {
                parsed = nil;
            }
        }
    }
    NSString *error = nil;
    if (!parsed) {
        error = match ? @"INVALID_MEASUREMENT_DATE" : @"INVALID_MEASUREMENT_DATE_FORMAT";
    } else if ([parsed timeIntervalSince1970] > [collectedAtMs doubleValue] / 1000.0 + 24.0 * 60.0 * 60.0) {
        error = @"FUTURE_MEASUREMENT_DATE";
    }
    return @{@"measurementDateRaw": raw,
             @"measurementDateValid": @(error == nil),
             @"measurementDateError": error ?: [NSNull null]};
}

- (void)annotateHistoryDatesInData:(NSMutableDictionary *)data collectedAtMs:(NSNumber *)collectedAtMs {
    NSArray<NSString *> *arrayKeys = @[
        @"arrayTotalActivityData", @"arrayDetailActivityData", @"arrayDetailSleepData",
        @"arrayContinuousHR", @"arraySingleHR", @"arrayActivityModeData", @"arrayHRVData",
        @"arrayManualSpo2Data", @"arrayAutomaticSpo2Data", @"arrayTemperatureData",
        @"arrayDetailSleepAndActivityData", @"arrayPPIData"
    ];
    NSArray<NSString *> *dateKeys = @[
        @"date", @"Date", @"startTime", @"StartTime", @"startDate",
        @"startTime_SleepData", @"measurementTime", @"timestamp", @"time", @"Time"
    ];
    for (NSString *arrayKey in arrayKeys) {
        NSArray *records = [data[arrayKey] isKindOfClass:[NSArray class]] ? data[arrayKey] : nil;
        if (!records) continue;
        NSMutableArray *annotated = [NSMutableArray arrayWithCapacity:records.count];
        for (id item in records) {
            if (![item isKindOfClass:[NSDictionary class]]) {
                [annotated addObject:item];
                continue;
            }
            NSMutableDictionary *record = [item mutableCopy];
            id date = nil;
            for (NSString *key in dateKeys) {
                if (record[key] && record[key] != [NSNull null]) { date = record[key]; break; }
            }
            [record addEntriesFromDictionary:[self measurementDateValidation:date collectedAtMs:collectedAtMs]];
            [annotated addObject:record];
        }
        data[arrayKey] = annotated;
    }
}

- (id)valueOrNull:(id)value {
    return value ?: [NSNull null];
}

- (nullable NSNumber *)numberFromValue:(id)value {
    if ([value isKindOfClass:[NSNumber class]]) return value;
    if ([value isKindOfClass:[NSString class]]) {
        NSNumberFormatter *formatter = [[NSNumberFormatter alloc] init];
        return [formatter numberFromString:value];
    }
    return nil;
}

- (nullable NSNumber *)firstNumberInDictionary:(NSDictionary *)dict keys:(NSArray<NSString *> *)keys {
    if (![dict isKindOfClass:[NSDictionary class]]) return nil;
    for (NSString *key in keys) {
        NSNumber *number = [self numberFromValue:dict[key]];
        if (number) return number;
    }
    return nil;
}

- (nullable NSDictionary *)lastDictionaryForKeys:(NSArray<NSString *> *)keys inData:(NSDictionary *)data {
    if (![data isKindOfClass:[NSDictionary class]]) return nil;
    for (NSString *key in keys) {
        NSArray *array = [data[key] isKindOfClass:[NSArray class]] ? data[key] : nil;
        if (array.count == 0) continue;
        id last = array.lastObject;
        if ([last isKindOfClass:[NSDictionary class]]) return last;
    }
    return nil;
}

- (nullable NSNumber *)lastNumberInArray:(NSArray *)array {
    if (![array isKindOfClass:[NSArray class]] || array.count == 0) return nil;
    for (NSInteger i = array.count - 1; i >= 0; i--) {
        NSNumber *number = [self numberFromValue:array[i]];
        if (number) return number;
    }
    return nil;
}

- (NSInteger)arrayCountForKeys:(NSArray<NSString *> *)keys inData:(NSDictionary *)data {
    NSInteger count = 0;
    if (![data isKindOfClass:[NSDictionary class]]) return count;
    for (NSString *key in keys) {
        NSArray *array = [data[key] isKindOfClass:[NSArray class]] ? data[key] : nil;
        count += array.count;
    }
    return count;
}

- (NSDictionary *)buildHealthStatusFromData:(NSDictionary *)data dataType:(NSNumber *)dataType {
    NSNumber *steps = [self firstNumberInDictionary:data keys:@[@"steps", @"step", @"stepCount", @"totalSteps"]];
    NSNumber *calories = [self firstNumberInDictionary:data keys:@[@"calories", @"calorie"]];
    NSNumber *distance = [self firstNumberInDictionary:data keys:@[@"distance"]];
    NSNumber *heartRate = [self firstNumberInDictionary:data keys:@[@"heartRate", @"hr"]];
    NSNumber *spo2 = [self firstNumberInDictionary:data keys:@[@"spo2"]];
    NSNumber *temperature = [self firstNumberInDictionary:data keys:@[@"temperature"]];
    NSNumber *hrv = [self firstNumberInDictionary:data keys:@[@"hrv"]];
    NSNumber *rrInterval = [self firstNumberInDictionary:data
                                                    keys:@[@"RRIntervalData",
                                                           @"rrIntervalData",
                                                           @"rrInterval",
                                                           @"rr",
                                                           @"RR",
                                                           @"ppi",
                                                           @"PPI",
                                                           @"ppiData",
                                                           @"PPIData"]];
    NSNumber *stress = [self firstNumberInDictionary:data keys:@[@"stress"]];

    NSDictionary *activity = [self lastDictionaryForKeys:@[@"arrayTotalActivityData", @"arrayDetailActivityData", @"arrayActivity"] inData:data];
    if (!steps) steps = [self firstNumberInDictionary:activity keys:@[@"steps", @"step"]];
    if (!calories) calories = [self firstNumberInDictionary:activity keys:@[@"calories", @"calorie"]];
    if (!distance) distance = [self firstNumberInDictionary:activity keys:@[@"distance"]];

    NSDictionary *activityMode = [self lastDictionaryForKeys:@[@"arrayActivityModeData", @"arrayActivityMode"] inData:data];
    if (!steps) steps = [self firstNumberInDictionary:activityMode keys:@[@"steps", @"step"]];
    if (!calories) calories = [self firstNumberInDictionary:activityMode keys:@[@"calories", @"calorie"]];
    if (!distance) distance = [self firstNumberInDictionary:activityMode keys:@[@"distance"]];
    if (!heartRate) heartRate = [self firstNumberInDictionary:activityMode keys:@[@"heartRate", @"hr"]];

    NSDictionary *singleHR = [self lastDictionaryForKeys:@[@"arraySingleHR"] inData:data];
    if (!heartRate) heartRate = [self firstNumberInDictionary:singleHR keys:@[@"singleHR", @"heartRate", @"hr"]];

    NSDictionary *continuousHR = [self lastDictionaryForKeys:@[@"arrayContinuousHR"] inData:data];
    if (!heartRate && [continuousHR[@"arrayHR"] isKindOfClass:[NSArray class]]) {
        heartRate = [self lastNumberInArray:continuousHR[@"arrayHR"]];
    }

    NSDictionary *manualSpo2 = [self lastDictionaryForKeys:@[@"arrayManualSpo2Data"] inData:data];
    NSDictionary *autoSpo2 = [self lastDictionaryForKeys:@[@"arrayAutomaticSpo2Data", @"arraySpo2"] inData:data];
    if (!spo2) spo2 = [self firstNumberInDictionary:manualSpo2 keys:@[@"manualSpo2Data", @"spo2"]];
    if (!spo2) spo2 = [self firstNumberInDictionary:autoSpo2 keys:@[@"automaticSpo2Data", @"spo2"]];

    NSDictionary *temp = [self lastDictionaryForKeys:@[@"arrayTemperatureData", @"arrayemperatureData", @"arrayTemperature"] inData:data];
    if (!temperature) temperature = [self firstNumberInDictionary:temp keys:@[@"temperature", @"bodyTemperature", @"axillaryTemperature"]];

    NSDictionary *hrvRecord = [self lastDictionaryForKeys:@[@"arrayHRVData"] inData:data];
    if (!hrv) hrv = [self firstNumberInDictionary:hrvRecord keys:@[@"hrv"]];
    if (!stress) stress = [self firstNumberInDictionary:hrvRecord keys:@[@"stress"]];
    if (!heartRate) heartRate = [self firstNumberInDictionary:hrvRecord keys:@[@"heartRate", @"hr"]];

    NSDictionary *rrRecord = [self lastDictionaryForKeys:@[@"arrayPPIData",
                                                           @"arrayPpiData",
                                                           @"arrayPPI",
                                                           @"arrayPpi",
                                                           @"arrayRRIntervalData",
                                                           @"arrayRRIntervals",
                                                           @"arrayRRInterval",
                                                           @"ppiData",
                                                           @"ppi",
                                                           @"rrData",
                                                           @"RRIntervalData"] inData:data];
    if (!rrInterval) {
        rrInterval = [self firstNumberInDictionary:rrRecord
                                              keys:@[@"rrInterval",
                                                     @"RRIntervalData",
                                                     @"rrIntervalData",
                                                     @"rr",
                                                     @"RR",
                                                     @"ppi",
                                                     @"PPI",
                                                     @"ppiData",
                                                     @"PPIData",
                                                     @"value"]];
    }

    NSDictionary *sleep = [self lastDictionaryForKeys:@[@"arrayDetailSleepAndActivityData", @"arrayDetailSleepData"] inData:data];
    NSNumber *sleepMinutes = [self firstNumberInDictionary:sleep keys:@[@"totalSleepTime", @"sleepTotalTime", @"totalMinutes"]];
    NSNumber *awakeMinutes = [self firstNumberInDictionary:sleep keys:@[@"awakeDurationMinutes"]];
    NSString *sleepStart = [self stringOrNil:sleep[@"startTime_SleepData"]]
        ?: [self stringOrNil:sleep[@"startTime"]]
        ?: [self stringOrNil:sleep[@"startDate"]]
        ?: [self stringOrNil:sleep[@"date"]];
    if ([sleep[@"measurementDateValid"] respondsToSelector:@selector(boolValue)] &&
        ![sleep[@"measurementDateValid"] boolValue]) {
        sleepStart = nil;
    }

    return @{
        @"isSleeping": [NSNull null],
        @"steps": [self valueOrNull:steps],
        @"calories": [self valueOrNull:calories],
        @"distance": [self valueOrNull:distance],
        @"heartRate": [self valueOrNull:heartRate],
        @"spo2": [self valueOrNull:spo2],
        @"temperature": [self valueOrNull:temperature],
        @"hrv": [self valueOrNull:hrv],
        @"rrInterval": [self valueOrNull:rrInterval],
        @"stress": [self valueOrNull:stress],
        @"sleepMinutes": [self valueOrNull:sleepMinutes],
        @"awakeMinutes": [self valueOrNull:awakeMinutes],
        @"lastSleepStart": [self valueOrNull:sleepStart],
        @"sourceDataType": dataType ?: @(-1),
    };
}

- (NSDictionary *)buildMetricsFromData:(NSDictionary *)data {
    return @{
        @"records": @{
            @"sleep": @([self arrayCountForKeys:@[@"arrayDetailSleepData", @"arrayDetailSleepAndActivityData"] inData:data]),
            @"activity": @([self arrayCountForKeys:@[@"arrayTotalActivityData", @"arrayDetailActivityData", @"arrayActivity"] inData:data]),
            @"activityMode": @([self arrayCountForKeys:@[@"arrayActivityModeData", @"arrayActivityMode"] inData:data]),
            @"heartRateContinuous": @([self arrayCountForKeys:@[@"arrayContinuousHR"] inData:data]),
            @"heartRateSingle": @([self arrayCountForKeys:@[@"arraySingleHR"] inData:data]),
            @"spo2Automatic": @([self arrayCountForKeys:@[@"arrayAutomaticSpo2Data", @"arraySpo2"] inData:data]),
            @"spo2Manual": @([self arrayCountForKeys:@[@"arrayManualSpo2Data"] inData:data]),
            @"temperature": @([self arrayCountForKeys:@[@"arrayTemperatureData", @"arrayemperatureData", @"arrayTemperature"] inData:data]),
            @"hrv": @([self arrayCountForKeys:@[@"arrayHRVData"] inData:data]),
            @"rr": @([self arrayCountForKeys:@[@"arrayPPIData",
                                               @"arrayPpiData",
                                               @"arrayPPI",
                                               @"arrayPpi",
                                               @"arrayRRIntervalData",
                                               @"arrayRRIntervals",
                                               @"arrayRRInterval",
                                               @"ppiData",
                                               @"ppi",
                                               @"rrData",
                                               @"RRIntervalData"] inData:data]),
        },
    };
}

- (NSString *)dataTypeNameFromNumber:(NSNumber *)dataType {
    switch ([dataType integerValue]) {
        case 24: return @"RealTimeStep";
        case 25: return @"TotalActivityData";
        case 26: return @"DetailActivityData";
        case 27: return @"DetailSleepData";
        case 28: return @"DynamicHR";
        case 29: return @"StaticHR";
        case 30: return @"ActivityModeData";
        case 41: return @"HRVData";
        case 45: return @"AutomaticSpo2Data";
        case 46: return @"ManualSpo2Data";
        case 48: return @"TemperatureData";
        case 81: return @"DetailSleepAndActivityData";
        case 66: return @"OpenRRInterval";
        case 67: return @"CloseRRInterval";
        case 68: return @"RealtimeRRIntervalData";
        case 69: return @"RealtimePPIData";
        case 70: return @"RealtimePPGData";
        case 71: return @"PPGStartSucceeded";
        case 72: return @"PPGStartFailed";
        case 73: return @"PPGResult";
        case 74: return @"PPGStop";
        case 75: return @"PPGQuit";
        case 76: return @"PPGMeasurementProgress";
        case 82: return @"PPIData";
        default: return @"Unknown";
    }
}

- (id)jsonSafeObject:(id)obj {
    if (!obj || obj == [NSNull null]) return [NSNull null];

    if ([obj isKindOfClass:[NSString class]] ||
        [obj isKindOfClass:[NSNumber class]] ||
        [obj isKindOfClass:[NSNull class]]) {
        return obj;
    }

    if ([obj isKindOfClass:[NSDate class]]) {
        NSISO8601DateFormatter *fmt = [[NSISO8601DateFormatter alloc] init];
        return [fmt stringFromDate:(NSDate *)obj];
    }

    if ([obj isKindOfClass:[NSArray class]]) {
        NSArray *arr = (NSArray *)obj;
        NSMutableArray *safe = [NSMutableArray arrayWithCapacity:arr.count];
        for (id item in arr) {
            [safe addObject:[self jsonSafeObject:item] ?: [NSNull null]];
        }
        return safe;
    }

    if ([obj isKindOfClass:[NSDictionary class]]) {
        NSDictionary *dict = (NSDictionary *)obj;
        NSMutableDictionary *safe = [NSMutableDictionary dictionaryWithCapacity:dict.count];
        for (id key in dict) {
            NSString *safeKey = [key isKindOfClass:[NSString class]] ? key : [key description];
            safe[safeKey] = [self jsonSafeObject:dict[key]] ?: [NSNull null];
        }
        return safe;
    }

    return [obj description] ?: @"";
}

- (NSDictionary *)jsonSafeDictionary:(NSDictionary *)dict {
    id safe = [self jsonSafeObject:dict];
    return [safe isKindOfClass:[NSDictionary class]] ? safe : @{};
}

- (id)parsedResponseBodyFromData:(NSData *)data response:(NSHTTPURLResponse *)response {
    if (!data || data.length == 0) return [NSNull null];

    id json = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
    if (json) return [self jsonSafeObject:json];

    NSString *text = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
    return text ?: [NSNull null];
}

- (void)sendUploadStatusEvent:(NSDictionary *)body {
    dispatch_async(dispatch_get_main_queue(), ^{
        [self sendEventWithName:@"BleUploadStatus" body:body ?: @{}];
    });
}

- (NSDictionary *)uploadCorrelation:(NSDictionary *)data {
    NSMutableDictionary *ids = [NSMutableDictionary dictionary];
    for (NSString *key in @[@"clientUploadId", @"clientAttemptId", @"clientSyncId"]) {
        id value = data[key];
        if ([value isKindOfClass:[NSString class]] || [value isKindOfClass:[NSNumber class]]) ids[key] = value;
    }
    return ids;
}

- (void)rejectUpload:(NSDictionary *)ids reason:(NSString *)reason {
    NSMutableDictionary *event = [ids mutableCopy];
    [event addEntriesFromDictionary:@{@"stage": @"error", @"attempt": @0, @"retriesLeft": @0, @"message": reason}];
    [self sendUploadStatusEvent:event];
}

- (void)submitUpload:(NSDictionary *)input endpoint:(NSString *)overrideEndpoint
       configuration:(NSDictionary *)configuration bandPacket:(BOOL)bandPacket {
    NSDictionary *data = [input isKindOfClass:[NSDictionary class]] ? input : @{};
    NSDictionary *ids = [self uploadCorrelation:data];
    if (_pendingUploads >= 1024) {
        [self rejectUpload:ids reason:@"Native upload queue is full"];
        return;
    }
    NSString *baseUrl = [self stringOrNil:configuration[@"baseUrl"]];
    NSString *endpoint = bandPacket ? [self stringOrNil:configuration[@"endpoint"]] : overrideEndpoint;
    NSString *deviceId = [self stringOrNil:configuration[@"deviceId"]] ?: @"";
    NSString *token = [self stringOrNil:configuration[@"authToken"]] ?: @"";
    if (bandPacket && endpoint.length == 0) endpoint = kDefaultUploadEndpoint;
    NSURL *url = baseUrl.length && endpoint.length ? [NSURL URLWithString:[NSString stringWithFormat:@"%@%@",
        [self normalizedBaseURL:baseUrl], [self normalizedEndpoint:endpoint]]] : nil;
    if (!url.host.length || ![@[@"http", @"https"] containsObject:url.scheme.lowercaseString]) {
        [self rejectUpload:ids reason:@"Invalid upload URL"];
        return;
    }
    double timeout = [[self numberOrNil:configuration[@"timeoutMs"]] doubleValue];
    timeout = timeout > 0 ? MAX(1.0, MIN(120.0, timeout / 1000.0)) : 30.0;
    NSInteger retries = MAX(0, MIN(3, [[self numberOrNil:configuration[@"retryCount"]] integerValue]));
    NSDictionary *body;
    NSData *json;
    @try {
        if (bandPacket) {
            body = [self buildServerBodyFromBlePayload:data deviceId:deviceId];
        } else {
            NSMutableDictionary *custom = [@{@"deviceId": deviceId, @"timestamp": [self isoTimestampNow]} mutableCopy];
            [custom addEntriesFromDictionary:[self jsonSafeDictionary:data]];
            body = custom;
        }
        json = [NSJSONSerialization dataWithJSONObject:body options:0 error:NULL];
    } @catch (NSException *exception) {
        json = nil;
    }
    if (!json) {
        [self rejectUpload:ids reason:@"Unable to serialize upload body"];
        return;
    }

    NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:url];
    request.HTTPMethod = @"POST";
    request.timeoutInterval = timeout;
    request.HTTPBody = json;
    [request setValue:@"application/json" forHTTPHeaderField:@"Content-Type"];
    if (token.length) [request setValue:token forHTTPHeaderField:@"Authorization"];
    _pendingUploads++;
    NSURLRequest *snapshot = [request copy];
    __weak typeof(self) weakSelf = self;
    [_uploadJobs addObject:[^{
        [weakSelf attemptUpload:snapshot body:body ids:ids attempt:1 retriesLeft:retries];
    } copy]];
    [self flushUploads];
}

- (void)flushUploads {
    while (_activeUploads < 4 && _uploadJobs.count > 0) {
        dispatch_block_t job = _uploadJobs.firstObject;
        [_uploadJobs removeObjectAtIndex:0];
        _activeUploads++;
        job();
    }
}

- (void)attemptUpload:(NSURLRequest *)request body:(NSDictionary *)body ids:(NSDictionary *)ids
               attempt:(NSInteger)attempt retriesLeft:(NSInteger)retriesLeft {
    NSMutableDictionary *metadata = [ids mutableCopy];
    [metadata addEntriesFromDictionary:@{
        @"attempt": @(attempt), @"retriesLeft": @(retriesLeft),
        @"url": request.URL.absoluteString ?: @"",
        @"request": @{@"method": @"POST", @"headers": @{@"Content-Type": @"application/json"}, @"body": body}
    }];
    metadata[@"stage"] = @"request";
    [self sendUploadStatusEvent:[metadata copy]];

    NSURLSessionConfiguration *config = [NSURLSessionConfiguration ephemeralSessionConfiguration];
    config.timeoutIntervalForRequest = request.timeoutInterval;
    config.timeoutIntervalForResource = request.timeoutInterval;
    NSURLSession *session = [NSURLSession sessionWithConfiguration:config delegate:self delegateQueue:nil];
    NSURLSessionDataTask *task = [session dataTaskWithRequest:request completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
        [session finishTasksAndInvalidate];
        NSHTTPURLResponse *http = [response isKindOfClass:[NSHTTPURLResponse class]] ? (id)response : nil;
        NSInteger status = http.statusCode;
        BOOL ok = status >= 200 && status < 300 && !error;
        BOOL retryable = status == 408 || status == 429 || (status >= 500 && status <= 599) || (!http && error);
        dispatch_async(dispatch_get_main_queue(), ^{
            if (retryable && retriesLeft > 0) {
                int64_t backoff = (500 * NSEC_PER_MSEC) << (attempt - 1);
                dispatch_after(dispatch_time(DISPATCH_TIME_NOW, backoff), dispatch_get_main_queue(), ^{
                    [self attemptUpload:request body:body ids:ids attempt:attempt + 1 retriesLeft:retriesLeft - 1];
                });
                return;
            }
            self->_pendingUploads--;
            self->_activeUploads--;
            metadata[@"stage"] = ok ? @"success" : @"error";
            if (ok) metadata[@"deliveryStatus"] = @"HTTP_ACCEPTED";
            metadata[@"response"] = http ? @{
                @"ok": @(ok), @"status": @(status),
                @"statusText": [NSHTTPURLResponse localizedStringForStatusCode:status],
                @"headers": [self jsonSafeObject:http.allHeaderFields ?: @{}],
                @"body": [self parsedResponseBodyFromData:data response:http] ?: [NSNull null],
            } : (id)[NSNull null];
            if (!ok) {
                metadata[@"retriesLeft"] = @0;
                metadata[@"message"] = status ? [NSString stringWithFormat:@"Server responded %ld", (long)status]
                                               : @"Upload transport failed";
            }
            [self sendUploadStatusEvent:metadata];
            [self flushUploads];
        });
    }];
    [task resume];
}

- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task
    willPerformHTTPRedirection:(NSHTTPURLResponse *)response newRequest:(NSURLRequest *)request
             completionHandler:(void (^)(NSURLRequest *))completionHandler {
    completionHandler(nil);
}

@end
