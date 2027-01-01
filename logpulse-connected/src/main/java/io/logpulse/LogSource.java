package io.logpulse;

import static io.logpulse.Domain.*;

import java.io.IOException;
import java.time.LocalDateTime;

interface LogSource {
    Scope scope();
    Batch read(LocalDateTime checkpoint) throws IOException;
    default boolean scheduled() { return true; }
    default boolean simulated() { return scope().mode() == Mode.SYNTHETIC; }
}
