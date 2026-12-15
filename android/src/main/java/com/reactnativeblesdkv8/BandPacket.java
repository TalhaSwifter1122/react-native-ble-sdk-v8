package com.reactnativeblesdkv8;

import com.jstyle.blesdkv8.other.ResolveUtil;

import java.time.Instant;
import java.time.LocalDateTime;
import java.time.ZoneId;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

final class BandPacket {
    private static final DateTimeFormatter ISO = DateTimeFormatter
            .ofPattern("uuuu-MM-dd'T'HH:mm:ss.SSS'Z'").withZone(ZoneId.of("UTC"));
    private static final DateTimeFormatter LOCAL = DateTimeFormatter
            .ofPattern("uuuu-MM-dd HH:mm:ss.SSS xxxxx");

    /** iOS numeric dataType → iOS-style name (mirrors RNBleSdkV8.m dataTypeNameFromNumber). */
    private static final Map<Integer, String> IOS_DT_NAME = new LinkedHashMap<>();
    static {
        IOS_DT_NAME.put(24, "RealTimeStep");
        IOS_DT_NAME.put(25, "TotalActivityData");
        IOS_DT_NAME.put(26, "DetailActivityData");
        IOS_DT_NAME.put(27, "DetailSleepData");
        IOS_DT_NAME.put(28, "DynamicHR");
        IOS_DT_NAME.put(29, "StaticHR");
        IOS_DT_NAME.put(30, "ActivityModeData");
        IOS_DT_NAME.put(41, "HRVData");
        IOS_DT_NAME.put(45, "AutomaticSpo2Data");
        IOS_DT_NAME.put(46, "ManualSpo2Data");
        IOS_DT_NAME.put(48, "TemperatureData");
        IOS_DT_NAME.put(66, "OpenRRInterval");
        IOS_DT_NAME.put(67, "CloseRRInterval");
        IOS_DT_NAME.put(68, "RealtimeRRIntervalData");
        IOS_DT_NAME.put(69, "RealtimePPIData");
        IOS_DT_NAME.put(70, "RealtimePPGData");
        IOS_DT_NAME.put(71, "PPGStartSucceeded");
        IOS_DT_NAME.put(72, "PPGStartFailed");
        IOS_DT_NAME.put(73, "PPGResult");
        IOS_DT_NAME.put(74, "PPGStop");
        IOS_DT_NAME.put(75, "PPGQuit");
        IOS_DT_NAME.put(76, "PPGMeasurementProgress");
        IOS_DT_NAME.put(81, "DetailSleepAndActivityData");
        IOS_DT_NAME.put(82, "PPIData");
    }

    static String uploadTypeName(int type) {
        return IOS_DT_NAME.getOrDefault(type, "Unknown");
    }

    private BandPacket() {}

    static String timestamp(long millis) {
        return ISO.format(Instant.ofEpochMilli(millis));
    }

    static String localTimestamp(long millis) {
        return localTimestamp(millis, ZoneId.systemDefault());
    }

    private static String localTimestamp(long millis, ZoneId zone) {
        return LOCAL.withZone(zone).format(Instant.ofEpochMilli(millis));
    }

    static Map<String, Object> fields(Object... pairs) {
        Map<String, Object> result = new LinkedHashMap<>();
        for (int i = 0; i < pairs.length; i += 2) {
            result.put((String) pairs[i], pairs[i + 1]);
        }
        return result;
    }

    @SuppressWarnings("unchecked")
    static Map<String, Object> map(Object value) {
        return value instanceof Map ? (Map<String, Object>) value : Collections.emptyMap();
    }

    static Object first(Map<String, Object> data, String... keys) {
        for (String key : keys) {
            Object value = data.get(key);
            if (value != null) return value;
        }
        return null;
    }

    static Number number(Object value) {
        if (value instanceof Number && Double.isFinite(((Number) value).doubleValue())) return (Number) value;
        if (value instanceof String) {
            try {
                double parsed = Double.parseDouble(((String) value).trim());
                return Double.isFinite(parsed) ? parsed : null;
            } catch (NumberFormatException ignored) {}
        }
        return null;
    }

    static Number number(Map<String, Object> data, String... keys) {
        for (String key : keys) {
            Number value = number(data.get(key));
            if (value != null) return value;
        }
        return null;
    }

    static Number or(Number... values) {
        for (Number value : values) if (value != null) return value;
        return null;
    }

    private static double offset(Map<String, Object> config, String key) {
        Number value = number(config.get(key));
        return value == null ? 0 : value.doubleValue();
    }

    private static void adjust(Map<String, Object> data, String key, double delta) {
        Number value = number(data.get(key));
        if (value != null && delta != 0) data.put(key, Math.max(0, value.doubleValue() + delta));
    }

    private static List<Number> numbers(Object value, boolean hex) {
        List<?> input;
        if (value instanceof List) input = (List<?>) value;
        else if (value instanceof String) {
            String source = ((String) value).replaceAll("[\\[\\]']", "").trim();
            input = java.util.Arrays.asList(source.split("[,\\s]+"));
        } else input = Collections.singletonList(value);
        List<Number> result = new ArrayList<>(input.size());
        for (Object item : input) {
            Number parsed = hex && item instanceof String && ((String) item).matches("[a-fA-F]")
                    ? Integer.parseInt((String) item, 16) : number(item);
            if (parsed != null) result.add(parsed);
        }
        return result;
    }

    static Map<String, Object> normalize(Map<String, Object> vendor, int rawType, int type, String typeName,
                                        String uuid, String name, long millis, Map<String, Object> offsets, ZoneId zone) {
        String time = timestamp(millis);
        String local = localTimestamp(millis, zone);
        Object rawEnd = first(vendor, "End", "dataEnd", "DataEnd");
        Boolean end = historyEnd(rawEnd);
        boolean history = historyKey(rawType) != null;
        boolean dataEnd = end != null ? end : !history;
        Map<String, Object> packet = fields("dataType", type, "iosDataType", type,
                "rawDataType", rawType, "dataTypeName", typeName, "dataEnd", dataEnd,
                "uuid", uuid == null ? "" : uuid, "platform", "android", "rawVendorPayload", vendor);
        if (uuid != null) packet.put("address", uuid);
        if (name != null) packet.put("name", name);
        Map<String, Object> clock = fields("packetTimestamp", time, "receivedAt", time, "collectedAt", time,
                "timestampMs", millis, "packetTimestampMs", millis, "collectedAtMs", millis, "collectedAtLocal", local);
        packet.putAll(clock);
        packet.putAll(fields("timestamp", time, "sensorTimestamp", time, "sensorTimestampMs", millis));

        Object content = first(vendor, "Data", "dicData");
        if (history) {
            packet.put("vendorDataEnd", rawEnd);
            packet.put("historyStatus", end == null ? "UNKNOWN" : end ? "COMPLETED" : "MORE_DATA");
        }
        Map<String, Object> data = new LinkedHashMap<>(map(content));
        if (rawType == 127 && content instanceof List) {
            List<Map<String, Object>> groups = new ArrayList<>();
            for (Object item : (List<?>) content) {
                if (item instanceof Map) groups.add(ppiGroup(map(item), millis, zone));
            }
            data.put("arrayPPIData", groups);
            data.putAll(clock);
            packet.put("data", data);
            return packet;
        }
        if (content != null) packet.putAll(fields("Data", content, "dicData", content));
        if (content instanceof List) {
            String key = historyKey(rawType);
            if (key != null) {
                List<Map<String, Object>> records = new ArrayList<>();
                for (Object item : (List<?>) content) {
                    if (item instanceof Map) records.add(historyRecord(map(item), rawType, offsets, millis, zone));
                }
                data.put(key, records);
                if (rawType == 127) normalizePpiHistory(data, records, time, local, millis);
            } else {
                data.put("records", content);
            }
        } else {
            normalizeReading(data, rawType, type, offsets, time, millis);
        }
        data.putAll(clock);
        packet.put("data", data);
        return packet;
    }

    /** Creates a stable UUID-formatted public identifier while retaining the BLE address separately. */
    static String androidPeripheralUuid(String address) {
        if (address == null) return "";
        String hex = address.replace(":", "").replace("-", "").trim().toUpperCase(java.util.Locale.ROOT);
        if (!hex.matches("[0-9A-F]{12}")) return address;
        return hex.substring(0, 8) + "-" + hex.substring(8) + "-0000-8000-00805F9B34FB";
    }

    /** Reverses androidPeripheralUuid for connect calls; raw MAC addresses remain supported. */
    static String bluetoothAddressFromIdentifier(String identifier) {
        if (identifier == null) return null;
        String value = identifier.trim();
        if (BluetoothAddress.isAddress(value)) return value.toUpperCase(java.util.Locale.ROOT);
        String upper = value.toUpperCase(java.util.Locale.ROOT);
        if (!upper.matches("[0-9A-F]{8}-[0-9A-F]{4}-0000-8000-00805F9B34FB")) return value;
        String hex = upper.substring(0, 8) + upper.substring(9, 13);
        StringBuilder address = new StringBuilder(17);
        for (int i = 0; i < hex.length(); i += 2) {
            if (i > 0) address.append(':');
            address.append(hex, i, i + 2);
        }
        return address.toString();
    }

    private static final class BluetoothAddress {
        static boolean isAddress(String value) {
            return value.matches("(?i)[0-9a-f]{2}(:[0-9a-f]{2}){5}");
        }
    }

    private static Map<String, Object> ppiGroup(Map<String, Object> raw, long receivedAtMs, ZoneId zone) {
        Map<String, Object> group = new LinkedHashMap<>();
        Object rawValues = first(raw, "arrayPPIData", "ppiData", "PPIData", "PPI", "ppi",
                "RRIntervalData", "rrInterval");
        List<Number> values = numbers(rawValues, false);
        Object date = first(raw, "date", "Date", "time", "Time", "measureTime", "MeasureTime");
        Object groupCount = first(raw, "groupCount", "GroupCount", "group_count");
        Object currentIndex = first(raw, "currentIndex", "CurrentIndex", "current_index");
        if (raw.containsKey("serial_number")) group.put("serial_number", raw.get("serial_number"));
        if (groupCount != null) group.put("groupCount", groupCount);
        if (currentIndex != null) group.put("currentIndex", currentIndex);
        group.put("arrayPPIData", values);
        if (date != null) group.put("date", date);
        annotateMeasurementDate(group, date, receivedAtMs, zone);
        return group;
    }

    /** Keep vendor time unchanged and annotate whether it is safe to use as measurement time. */
    private static void annotateMeasurementDate(Map<String, Object> record, Object value, long receivedAtMs, ZoneId zone) {
        record.put("measurementDateRaw", value);
        String error = null;
        LocalDateTime parsed = null;
        if (!(value instanceof String) || ((String) value).trim().isEmpty()) {
            error = "MISSING_MEASUREMENT_DATE";
        } else {
            java.util.regex.Matcher matcher = java.util.regex.Pattern.compile(
                    "^(\\d{4})[./-](\\d{1,2})[./-](\\d{1,2})(?:[ T](\\d{1,2}):(\\d{1,2})(?::(\\d{1,2})(?:\\.(\\d{1,9}))?)?)?$")
                    .matcher(((String) value).trim());
            if (!matcher.matches()) {
                error = "INVALID_MEASUREMENT_DATE_FORMAT";
            } else {
                try {
                    int year = Integer.parseInt(matcher.group(1));
                    int month = Integer.parseInt(matcher.group(2));
                    int day = Integer.parseInt(matcher.group(3));
                    int hour = matcher.group(4) == null ? 0 : Integer.parseInt(matcher.group(4));
                    int minute = matcher.group(5) == null ? 0 : Integer.parseInt(matcher.group(5));
                    int second = matcher.group(6) == null ? 0 : Integer.parseInt(matcher.group(6));
                    if (year < 1) throw new java.time.DateTimeException("Year must be positive");
                    parsed = LocalDateTime.of(year, month, day, hour, minute, second);
                    if (matcher.group(7) != null) {
                        String fraction = (matcher.group(7) + "000000000").substring(0, 9);
                        parsed = parsed.withNano(Integer.parseInt(fraction));
                    }
                    Instant latestPlausible = Instant.ofEpochMilli(receivedAtMs).plusSeconds(24 * 60 * 60);
                    if (zone.getRules().getValidOffsets(parsed).isEmpty()) {
                        error = "INVALID_MEASUREMENT_DATE";
                    } else if (parsed.atZone(zone).toInstant().isAfter(latestPlausible)) {
                        error = "FUTURE_MEASUREMENT_DATE";
                    }
                } catch (java.time.DateTimeException | NumberFormatException exception) {
                    error = "INVALID_MEASUREMENT_DATE";
                }
            }
        }
        record.put("measurementDateValid", error == null);
        record.put("measurementDateError", error);
    }

    static Boolean historyEnd(Object value) {
        if (value instanceof Boolean) return (Boolean) value;
        if (value instanceof Number) {
            double flag = ((Number) value).doubleValue();
            if (flag == 1) return true;
            if (flag == 0) return false;
            return null;
        }
        if (value instanceof String) {
            String flag = value.toString().trim();
            if ("true".equalsIgnoreCase(flag) || "1".equals(flag)) return true;
            if ("false".equalsIgnoreCase(flag) || "0".equals(flag)) return false;
        }
        return null;
    }

    static String historyKey(int type) {
        switch (type) {
            case 24: return "arrayTotalActivityData";
            case 25: return "arrayDetailActivityData";
            case 26: return "arrayDetailSleepData";
            case 27: return "arrayContinuousHR";
            case 28: return "arraySingleHR";
            case 29: return "arrayActivityModeData";
            case 42: return "arrayHRVData";
            case 55: return "arrayManualSpo2Data";
            case 68: return "arrayAutomaticSpo2Data";
            case 59: case 62: return "arrayTemperatureData";
            case 121: return "arrayDetailSleepAndActivityData";
            case 127: return "arrayPPIData";
            default: return null;
        }
    }

    // ResolveUtil in blesdk_2301.jar reports completion for many undersized
    // buffers. Require the stream-specific marker at a record boundary.
    static void validateHistoryFrame(Map<String, Object> normalized, int rawType, byte[] frame,
                                     long receivedAtMs, ZoneId zone) {
        String key = historyKey(rawType);
        if (key == null) return;
        Map<String, Object> body = map(normalized.get("data"));
        Object content = body.get(key);
        boolean ended = Boolean.TRUE.equals(normalized.get("dataEnd"));
        if (!ended) {
            if (!(content instanceof List) || ((List<?>) content).isEmpty()) {
                normalized.put("historyStatus", "UNKNOWN");
                normalized.put("historyRejectionReason", "INVALID_HISTORY_RECORDS");
            }
            return;
        }
        int records = content instanceof List ? ((List<?>) content).size() : 0;
        if (content instanceof List && historyTerminalFrame(rawType, frame, records)) return;
        // The Android PPI resolver returns before decoding records whenever
        // it sees FF. A full V8 PPI group followed by its opcode/FF trailer
        // can be decoded separately without altering the original end flag.
        if (rawType == 127 && content instanceof List && records == 0
                && historyTerminalFrame(rawType, frame, 1)) {
            Object recovered = ResolveUtil.getppiData(Arrays.copyOf(frame, frame.length - 2)).get("dicData");
            if (recovered instanceof List && ((List<?>) recovered).size() == 1
                    && ((List<?>) recovered).get(0) instanceof Map) {
                body.put(key, Collections.singletonList(ppiGroup(map(((List<?>) recovered).get(0)), receivedAtMs, zone)));
                return;
            }
        }
        normalized.put("dataEnd", false);
        normalized.put("historyStatus", "UNKNOWN");
        normalized.put("historyRejectionReason", content instanceof List
                ? "INVALID_TERMINAL_FRAME" : "INVALID_TERMINAL_RECORDS");
    }

    private static boolean historyTerminalFrame(int type, byte[] frame, int records) {
        if (frame.length < 2 || frame[frame.length - 1] != (byte) 0xff) return false;
        // A standalone end frame repeats the history opcode before FF.
        if (records == 0) return frame.length == 2;
        int trailer = frame.length - 2;
        boolean opcodeTrailer = frame[trailer] == frame[0];
        // Some fixed-width Android resolvers recognize a single FF after the
        // last record. Prefer record-aligned pairs when checking either form.
        int singleMarker = frame.length - 1;
        switch (type) {
            case 24: return opcodeTrailer && (trailer == 26L * records || trailer == 27L * records);
            case 25: return terminalAt(25L * records, trailer, opcodeTrailer, singleMarker);
            case 29: return opcodeTrailer && trailer == 25L * records;
            case 26: return opcodeTrailer && (trailer == 34L * records || trailer == 130L * records);
            case 121: return terminalAt(130L * records, trailer, opcodeTrailer, singleMarker);
            case 27: return terminalAt(24L * records, trailer, opcodeTrailer, singleMarker);
            case 28: case 55: case 68: return terminalAt(10L * records, trailer, opcodeTrailer, singleMarker);
            case 42: return terminalAt(15L * records, trailer, opcodeTrailer, singleMarker);
            case 59: case 62: return terminalAt(11L * records, trailer, opcodeTrailer, singleMarker);
            case 127: return opcodeTrailer && records == 1 && trailer == 123;
            default: return false;
        }
    }

    private static boolean terminalAt(long boundary, int trailer, boolean opcodeTrailer, int singleMarker) {
        return boundary == singleMarker || (opcodeTrailer && boundary == trailer);
    }

    private static Map<String, Object> historyRecord(Map<String, Object> raw, int type,
                                                     Map<String, Object> config, long receivedAtMs, ZoneId zone) {
        Map<String, Object> record = new LinkedHashMap<>(raw);
        Object date = first(raw, "Date", "date", "StartTime", "startTime", "startTime_SleepData",
                "startDate", "Time", "time", "measureTime", "MeasureTime", "measurementTime", "timestamp");
        if (date != null) {
            record.put("date", date);
            record.put("startTime", date);
        }
        annotateMeasurementDate(record, date, receivedAtMs, zone);
        switch (type) {
            case 24: case 25: case 29:
                record.putAll(fields("steps", number(raw, "Step", "KDetailMinterStep", "steps", "step"),
                        "distance", number(raw, "Distance", "distance"), "calories", number(raw, "Calories", "calories")));
                if (type != 29) adjust(record, "steps", offset(config, "stepsOffset"));
                if (type == 24) record.putAll(fields("step", record.get("steps"),
                        "exerciseMinutes", number(raw, "ExerciseMinutes", "exerciseMinutes"), "goal", number(raw, "Goal", "goal")));
                if (type == 25) record.put("arraySteps", numbers(first(raw, "ArraySteps", "arraySteps"), false));
                if (type == 29) record.putAll(fields("activeMinutes", number(raw, "ActiveMinutes", "activeMinutes"),
                        "heartRate", number(raw, "HeartRate", "heartRate"), "pace", number(raw, "Pace", "pace"),
                        "activityMode", first(raw, "ActivityMode", "activityMode")));
                break;
            case 26: case 121:
                normalizeSleep(record, type == 121, config);
                break;
            case 27:
                List<Number> values = numbers(first(raw, "ArrayDynamicHR", "arrayDynamicHR", "arrayHR"), false);
                double hrOffset = offset(config, "heartRateOffset");
                if (hrOffset != 0) values.replaceAll(value -> Math.max(0, value.doubleValue() + hrOffset));
                record.put("arrayHR", values);
                break;
            case 28:
                record.put("singleHR", number(raw, "StaticHR", "singleHR"));
                adjust(record, "singleHR", offset(config, "heartRateOffset"));
                break;
            case 42:
                record.putAll(fields("hrv", number(raw, "hrvValue", "HRV", "hrv"),
                        "stress", number(raw, "Stress", "stress"), "heartRate", number(raw, "HeartRate", "heartRate")));
                adjust(record, "hrv", offset(config, "hrvOffset"));
                break;
            case 55: case 68:
                String key = type == 55 ? "manualSpo2Data" : "automaticSpo2Data";
                record.put(key, number(raw, "Blood_oxygen", key, "Manual"));
                if (type == 68) record.put("heartRate", number(raw, "HeartRate", "heartRate"));
                adjust(record, key, offset(config, "spo2Offset"));
                break;
            case 59: case 62:
                record.put("temperature", number(raw, "temperature", "Temperature", "axillaryTemperature", "TempData"));
                adjust(record, "temperature", offset(config, "temperatureOffset"));
                break;
            case 127:
                Object ppiValues = first(raw, "arrayPPIData", "ppiData", "PPIData", "PPI", "ppi", "RRIntervalData", "rrInterval");
                record.put("arrayPPIData", numbers(ppiValues, false));
                Object recordTime = first(raw, "Date", "date", "Time", "time", "MeasureTime", "measureTime",
                        "measurementTime", "timestamp", "StartTime", "startTime");
                if (recordTime != null) record.putAll(fields("measurementTime", recordTime, "timestamp", recordTime,
                        "collectedAt", recordTime));
                break;
            default:
                break;
        }
        return record;
    }

    private static void normalizePpiHistory(Map<String, Object> data, List<Map<String, Object>> records,
                                            String time, String local, long millis) {
        List<Map<String, Object>> normalized = new ArrayList<>();
        for (Map<String, Object> raw : records) {
            Map<String, Object> record = new LinkedHashMap<>(raw);
            Number interval = number(record, "ppi", "PPI", "PPIData", "RRIntervalData", "rrInterval");
            if (interval == null) continue;
            Object recordTime = first(record, "measurementTime", "timestamp", "collectedAt", "date", "time");
            String recordTimestamp = recordTime == null ? time : String.valueOf(recordTime);
            record.putAll(fields("ppi", interval, "PPI", interval, "rrInterval", interval,
                    "RRIntervalData", interval, "measurementTime", recordTimestamp,
                    "timestamp", recordTimestamp, "collectedAt", recordTimestamp,
                    "collectedAtLocal", local, "collectedAtMs", millis));
            normalized.add(record);
        }
        data.put("arrayPPIData", normalized);
        data.put("arrayRRIntervalData", normalized);
        if (!normalized.isEmpty()) {
            Map<String, Object> latest = normalized.get(normalized.size() - 1);
            Number interval = number(latest, "ppi");
            data.putAll(fields("ppi", interval, "PPI", interval, "rrInterval", interval,
                    "RRIntervalData", interval, "measurementTime", latest.get("measurementTime")));
        }
    }

    private static void normalizeSleep(Map<String, Object> record, boolean combined, Map<String, Object> config) {
        List<Number> stages = numbers(first(record, "Sleep_level", "ArraySleep", "arraySleepQuality"), combined);
        int unit = combined ? 1 : Math.max(1, or(number(record, "sleepUnitLength"), 1).intValue());
        int sleeping = 0;
        for (int i = 0; i < stages.size(); i++) {
            double value = stages.get(i).doubleValue();
            int stage = unit == 1 ? (value == 1 ? 2 : value == 2 ? 1 : value == 3 ? 3 : 0)
                    : (value < 0 || value > 100 ? 0 : value <= 10 ? 2 : value <= 40 ? 1 : 3);
            stages.set(i, stage);
            if (stage != 0) sleeping++;
        }
        Number sleepLength = combined ? null : number(record, "KSleepLength");
        double total = sleepLength == null ? sleeping * unit : sleepLength.doubleValue() * 6;
        double totalOffset = offset(config, "totalSleepTimeOffset");
        double awakeOffset = offset(config, "awakeDurationOffset");
        record.putAll(fields("startTime_SleepData", record.get("date"),
                "endTime", first(record, "EndTime", "endTime"), "arraySleepQuality", stages,
                "sleepUnitLength", unit, "sleepLength", stages.size(), "totalSleepTime", Math.max(0, total + totalOffset)));
        if (combined) record.put("activityData", numbers(first(record, "ActivityData", "activityData"), true));
        if (awakeOffset != 0 || totalOffset != 0) {
            record.put("awakeDurationMinutes", Math.max(0, (stages.size() - sleeping) * unit + awakeOffset));
        }
    }

    private static void normalizeReading(Map<String, Object> data, int rawType, int type, Map<String, Object> config,
                                         String time, long millis) {
        switch (rawType) {
            case 23:
                data.putAll(fields("steps", number(data, "Step", "step", "steps"),
                        "heartRate", number(data, "HeartRate", "heartRate"),
                        "calories", number(data, "Calories", "calories"), "distance", number(data, "Distance", "distance"),
                        "exerciseMinutes", number(data, "ExerciseMinutes", "exerciseMinutes"),
                        "activeMinutes", number(data, "ActiveMinutes", "activeMinutes"),
                        "temperature", number(data, "TempData", "temperature"), "spo2", number(data, "Blood_oxygen", "bloodOxygen", "spo2")));
                adjust(data, "steps", offset(config, "stepsOffset"));
                adjust(data, "heartRate", offset(config, "heartRateOffset"));
                data.putAll(fields("step", data.get("steps"), "stepCount", data.get("steps"), "hr", data.get("heartRate")));
                break;
            case 9:
                data.putAll(fields("battery", number(data, "BatteryLevel", "batteryLevel", "battery"),
                        "charging", first(data, "Chargingstate", "charging"), "voltage", number(data, "Voltage_value", "voltage")));
                break;
            case 11: data.put("deviceVersion", first(data, "DeviceVersion", "deviceVersion")); break;
            case 15: data.put("deviceName", first(data, "DeviceName", "deviceName")); break;
            case 10: data.put("macAddress", first(data, "MacAddress", "macAddress")); break;
            case 0: data.put("deviceTime", first(data, "DeviceTime", "deviceTime")); break;
            case 2:
                data.putAll(fields("sex", first(data, "Gender", "sex"), "age", number(data, "Age", "age"),
                        "height", number(data, "Height", "height"), "weight", number(data, "Weight", "weight"),
                        "stride", number(data, "Stride", "stepLength")));
                break;
            default: break;
        }
        if (type == 68 || type == 69) {
            Number interval = number(data, "RRIntervalData", "rrInterval", "rrIntervalData", "PPI", "ppi", "PPIData");
            if (interval != null) data.putAll(fields("rrInterval", interval, "ppi", interval));
            data.putAll(fields("measurementTime", time, "measurementTimeMs", millis));
        } else if (type == 70) {
            data.putAll(fields("ppgTimestamp", time, "measurementTime", time, "ppgTimestampMs", millis, "measurementTimeMs", millis));
        }
    }
}
