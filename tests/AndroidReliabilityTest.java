package com.reactnativeblesdkv8;

import com.jstyle.blesdkv8.callback.DataListener2301;
import com.jstyle.blesdkv8.Util.BleSDK;
import okhttp3.OkHttpClient;
import okhttp3.Protocol;
import okhttp3.Response;
import okhttp3.ResponseBody;

import java.time.Instant;
import java.time.ZoneId;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.TimeZone;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import static com.reactnativeblesdkv8.BandPacket.fields;

public final class AndroidReliabilityTest {
    public static void main(String[] args) throws Exception {
        packetAdmissionAndVendorFailure();
        historyFlagsAndNormalization();
        uploadRetriesAndSnapshots();
        uploadOverflowAndSerialization();
        System.out.println("4 Android host regression groups passed");
    }

    private static void packetAdmissionAndVendorFailure() {
        PacketWindow window = new PacketWindow(512);
        PacketWindow.Stream failed = new PacketWindow.Stream();
        for (int packet = 0; packet < 512; packet++) check(window.tryAcquire(), "slot " + packet);
        check(!window.tryAcquire(), "overflow must reject immediately");
        check(failed.interrupt() && failed.isInterrupted() && !failed.interrupt(), "report overflow once");
        PacketWindow.Stream next = new PacketWindow.Stream();
        check(!next.isInterrupted(), "connection epochs are independent");
        window.release();
        check(window.tryAcquire(), "completed delivery returns its slot");

        List<Map<String, Object>> parsed = new ArrayList<>();
        DataListener2301 listener = new DataListener2301() {
            @Override public void dataCallback(Map<String, Object> value) { parsed.add(value); }
            @Override public void dataCallback(byte[] bytes) {}
        };
        BleSDK.DataParsingWithData(new byte[]{0x66, (byte) 0xff}, listener);
        check("68".equals(parsed.get(0).get("dataType")), "0x66 uses the automatic SpO2 parser");
        check(Boolean.TRUE.equals(parsed.get(0).get("dataEnd")), "vendor recognizes end marker");
        try {
            BleSDK.DataParsingWithData(new byte[0], listener);
            throw new AssertionError("vendor parser should reject a truncated packet");
        } catch (RuntimeException expected) {
            check(next.interrupt(), "parser failure can invalidate the stream");
        }
    }

    private static void historyFlagsAndNormalization() {
        long instant = Instant.parse("2024-03-01T01:00:00Z").toEpochMilli();
        TimeZone previous = TimeZone.getDefault();
        try {
            TimeZone.setDefault(TimeZone.getTimeZone("America/Los_Angeles"));
            ZoneId receiptZone = ZoneId.systemDefault();
            TimeZone.setDefault(TimeZone.getTimeZone("Asia/Karachi"));
            Map<String, Object> raw = fields("End", null, "dataEnd", false, "dicData",
                    List.of(fields("date", "2024.02.29 23:59:59", "hrv", "0"),
                            fields("date", "2024.02.30 23:59:59")));
            Map<String, Object> packet = BandPacket.normalize(raw, 42, 41, "HRVData", null, null, instant, Map.of(), receiptZone);
            check(Boolean.FALSE.equals(packet.get("dataEnd")), "false fallback must survive a null End");
            check("MORE_DATA".equals(packet.get("historyStatus")), "explicit false");
            check(((String) packet.get("collectedAtLocal")).startsWith("2024-02-29 17:00"),
                    "receipt timezone is stable after device timezone changes");
            List<?> records = (List<?>) BandPacket.map(packet.get("data")).get("arrayHRVData");
            Map<String, Object> first = BandPacket.map(records.get(0));
            check("2024.02.29 23:59:59".equals(first.get("measurementDateRaw")), "preserve raw date");
            check(Boolean.TRUE.equals(first.get("measurementDateValid")), "leap day is valid");
            check(((Number) first.get("hrv")).doubleValue() == 0, "preserve a sensor zero");
            Map<String, Object> second = BandPacket.map(records.get(1));
            check(Boolean.FALSE.equals(second.get("measurementDateValid")), "reject invalid month boundary");
            check(second.get("hrv") == null, "missing sensor measurement stays missing");
            raw.remove("dataEnd");
            packet = BandPacket.normalize(raw, 42, 41, "HRVData", null, null, instant, Map.of(), receiptZone);
            check("UNKNOWN".equals(packet.get("historyStatus")), "missing flag is unknown");
            check(Boolean.FALSE.equals(packet.get("dataEnd")), "missing flag cannot terminate legacy history");
            check(Boolean.TRUE.equals(BandPacket.historyEnd("true")), "string terminal flag");
            check(BandPacket.historyEnd("invalid") == null, "malformed flag is unknown");
        } finally {
            TimeZone.setDefault(previous);
        }
    }

    private static void uploadRetriesAndSnapshots() throws Exception {
        BlockingQueue<Map<String, Object>> events = new LinkedBlockingQueue<>();
        List<String> auth = Collections.synchronizedList(new ArrayList<>());
        AtomicInteger calls = new AtomicInteger();
        OkHttpClient client = new OkHttpClient.Builder().addInterceptor(chain -> {
            auth.add(chain.request().header("Authorization"));
            int code = switch (chain.request().url().encodedPath()) {
                case "/permanent" -> 401;
                default -> calls.getAndIncrement() == 0 ? 503 : 200;
            };
            return new Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1)
                    .code(code).message("fixture").body(ResponseBody.create(new byte[0], null)).build();
        }).build();
        NativeBandUploader uploader = new NativeBandUploader(events::add, client);
        try {
            Map<String, Object> a = fields("baseUrl", "https://example.invalid", "authToken", "fixture-a",
                    "deviceId", "device-a", "endpoint", "/transient", "retryCount", 1);
            Map<String, Object> b = fields("baseUrl", "https://example.invalid", "authToken", "fixture-b",
                    "deviceId", "device-b", "retryCount", 3);
            Map<String, Object> ids = fields("clientUploadId", "upload", "clientAttemptId", "attempt", "clientSyncId", "sync");
            uploader.configure(a);
            uploader.upload(ids);
            Map<String, Object> request = event(events, "request");
            check(ids.equals(correlation(request)), "request correlation");
            uploader.configure(b);
            Map<String, Object> retried = event(events, "request");
            check(((Number) retried.get("attempt")).intValue() == 2, "transient response retries once");
            Map<String, Object> retryBody = BandPacket.map(BandPacket.map(retried.get("request")).get("body"));
            check("device-a".equals(retryBody.get("deviceId")), "retry retains original device ID");
            Map<String, Object> success = event(events, "success");
            check(ids.equals(correlation(success)), "success correlation");
            check("HTTP_ACCEPTED".equals(success.get("deliveryStatus")), "success scope");
            check(auth.equals(List.of("fixture-a", "fixture-a")), "retry retains original token");

            uploader.uploadToEndpoint("/permanent", ids);
            event(events, "request");
            Map<String, Object> permanent = event(events, "error");
            check(ids.equals(correlation(permanent)), "permanent failure correlation");
            check(BandPacket.map(permanent.get("response")).get("status").equals(401), "HTTP status");
            check(auth.equals(List.of("fixture-a", "fixture-a", "fixture-b")), "permanent failure issued once");
        } finally {
            uploader.close();
        }
    }

    private static void uploadOverflowAndSerialization() throws Exception {
        BlockingQueue<Map<String, Object>> events = new LinkedBlockingQueue<>();
        CountDownLatch release = new CountDownLatch(1);
        OkHttpClient client = new OkHttpClient.Builder().addInterceptor(chain -> {
            try {
                release.await(5, TimeUnit.SECONDS);
            } catch (InterruptedException error) {
                Thread.currentThread().interrupt();
            }
            return new Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1)
                    .code(200).message("fixture").body(ResponseBody.create(new byte[0], null)).build();
        }).build();
        NativeBandUploader uploader = new NativeBandUploader(events::add, client);
        try {
            uploader.configure(fields("baseUrl", "https://example.invalid"));
            Map<String, Object> ids = fields("clientUploadId", "upload", "clientAttemptId", "attempt", "clientSyncId", "sync");
            Map<String, Object> invalid = new HashMap<>(ids);
            invalid.put(null, "invalid object key");
            uploader.uploadToEndpoint("/fixture", invalid);
            Map<String, Object> serialization = event(events, "error");
            check(ids.equals(correlation(serialization)), "serialization failure correlation");
            check("Unable to serialize upload body".equals(serialization.get("message")), "serialization failure reason");

            for (int submission = 0; submission < 1024; submission++) uploader.upload(Map.of());
            uploader.upload(ids);
            Map<String, Object> overflow;
            do {
                overflow = events.poll(2, TimeUnit.SECONDS);
                check(overflow != null, "overflow event must arrive without waiting for the worker");
            } while (!"error".equals(overflow.get("stage")));
            check(ids.equals(correlation(overflow)), "queue overflow correlation");
            check("Native upload queue is full".equals(overflow.get("message")), "queue overflow reason");
        } finally {
            uploader.close();
            release.countDown();
        }
    }

    private static Map<String, Object> correlation(Map<String, Object> event) {
        return fields("clientUploadId", event.get("clientUploadId"),
                "clientAttemptId", event.get("clientAttemptId"), "clientSyncId", event.get("clientSyncId"));
    }

    private static Map<String, Object> event(BlockingQueue<Map<String, Object>> events, String stage) throws Exception {
        Map<String, Object> event = events.poll(3, TimeUnit.SECONDS);
        check(event != null && stage.equals(event.get("stage")), "expected " + stage + " event");
        return event;
    }

    private static void check(boolean condition, String message) {
        if (!condition) throw new AssertionError(message);
    }
}
