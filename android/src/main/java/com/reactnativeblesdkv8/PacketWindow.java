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
