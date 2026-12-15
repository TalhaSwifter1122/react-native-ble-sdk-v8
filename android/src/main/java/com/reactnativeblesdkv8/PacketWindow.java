package com.reactnativeblesdkv8;

import java.util.concurrent.Semaphore;
import java.util.concurrent.atomic.AtomicBoolean;

/** Bounds notifications from receipt through delivery, including across reconnects. */
final class PacketWindow {
    private final Semaphore slots;

    PacketWindow(int capacity) {
        slots = new Semaphore(capacity);
    }

    boolean tryAcquire() {
        return slots.tryAcquire();
    }

    void release() {
        slots.release();
    }

    /** Main-thread state for one submitted history page. */
    static final class Page {
        private boolean writeAcknowledged;
        private int notificationsPending;
        private String status;

        void notificationReceived() {
            notificationsPending++;
        }

        void notificationDelivered() {
            notificationsPending--;
        }

        void acknowledgeWrite() {
            writeAcknowledged = true;
        }

        void observe(String nextStatus) {
            if (!terminal()) status = nextStatus;
        }

        boolean terminal() {
            return "COMPLETED".equals(status) || "EMPTY".equals(status);
        }

        String readyStatus() {
            if (!writeAcknowledged || notificationsPending != 0) return null;
            return terminal() || "MORE_DATA".equals(status) ? status : null;
        }
    }

    static final class Stream {
        private final AtomicBoolean interrupted = new AtomicBoolean();

        boolean isInterrupted() {
            return interrupted.get();
        }

        boolean interrupt() {
            return interrupted.compareAndSet(false, true);
        }
    }
}
