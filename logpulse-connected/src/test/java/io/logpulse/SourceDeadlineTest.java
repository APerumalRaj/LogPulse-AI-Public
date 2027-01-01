package io.logpulse;

import static io.logpulse.Domain.*;
import static io.logpulse.InvestigationLab.AT;
import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.*;

import java.io.StringReader;
import java.nio.file.Path;
import java.sql.*;
import java.time.ZoneOffset;
import java.util.Calendar;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

class SourceDeadlineTest {
    @TempDir Path directory;

    @ParameterizedTest @ValueSource(strings = {"chunk", "streamEnd", "exhaustion", "close"})
    void streamingOrExhaustionBeyondBudgetCannotAdvanceAScheduledCheckpoint(String stage) throws Exception {
        var scope = new Scope(Mode.CONNECTED, "DEV", "BUDGET");
        var ticks = new AtomicLong();
        var chunks = new AtomicInteger();
        long expired = TimeUnit.SECONDS.toNanos(16);
        var count = new AtomicInteger();
        var source = new OracleSource(scope, new byte[32], () -> {
            int attempt = count.incrementAndGet();
            var session = mock(Connection.class);
            var probe = mock(PreparedStatement.class);
            var ping = mock(ResultSet.class);
            when(session.prepareStatement("SELECT 1 FROM DUAL")).thenReturn(probe);
            when(probe.executeQuery()).thenReturn(ping);
            when(ping.next()).thenReturn(true);
            when(ping.getInt(1)).thenReturn(1);
            var query = mock(PreparedStatement.class);
            var rows = mock(ResultSet.class);
            when(session.prepareStatement(startsWith("SELECT ERR_DT"))).thenReturn(query);
            when(query.executeQuery()).thenReturn(rows);
            if (attempt == 2 && (stage.equals("chunk") || stage.equals("streamEnd"))) {
                when(rows.next()).thenReturn(true, false);
                when(rows.getTimestamp(eq(1), any(Calendar.class))).thenReturn(Timestamp.from(AT.toInstant(ZoneOffset.UTC)));
                when(rows.getCharacterStream(2)).thenReturn(new StringReader(FinanceTest.FULL) {
                    @Override public int read(char[] data) throws java.io.IOException {
                        chunks.incrementAndGet();
                        int read = super.read(data);
                        if (read == -1 || stage.equals("chunk")) ticks.set(expired);
                        return read;
                    }
                });
            } else if (attempt == 2 && stage.equals("exhaustion")) {
                when(rows.next()).thenAnswer(call -> { ticks.set(expired); return false; });
            } else if (attempt == 2) {
                doAnswer(call -> { ticks.set(expired); return null; }).when(query).close();
            }
            return session;
        }, session -> count.get() == 1 ? AT : AT.plusMinutes(5), true, ticks::get);
        try (var db = new TestStore(directory)) {
            var collector = db.collector(source);
            assertThat(collector.poll(Trigger.MANUAL)).isTrue();
            assertThat(db.query.poll(scope).quality()).isEqualTo(Quality.EMPTY);
            assertThat(collector.scheduleEnabled()).isTrue();
            collector.scheduled();
            var failed = db.query.poll(scope);
            assertThat(failed.quality()).isEqualTo(Quality.UNAVAILABLE);
            assertThat(failed.note()).contains("timed out");
            assertThat(failed.checkpoint()).isEqualTo(AT);
            assertThat(chunks).hasValue(stage.equals("chunk") ? 1 : stage.equals("streamEnd") ? 2 : 0);
            assertThat(db.query.totals(scope).total()).isZero();
            assertThat(collector.scheduleEnabled()).isFalse();
            collector.scheduled();
            assertThat(count).hasValue(2);
        }
    }
}
