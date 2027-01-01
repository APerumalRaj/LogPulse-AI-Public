package io.logpulse;

import static io.logpulse.Domain.*;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.time.LocalDate;
import java.time.LocalDateTime;
import java.time.LocalTime;
import java.util.ArrayList;
import org.springframework.core.io.ClassPathResource;

record HistoricalSource(ObjectMapper mapper) implements LogSource {
    private static final Scope SCOPE = new Scope(Mode.HISTORICAL, "REPLAY", "MASKED");

    @Override public Scope scope() { return SCOPE; }

    @Override public Batch read(LocalDateTime checkpoint) throws IOException {
        try (var input = new ClassPathResource("fixtures/premia_window.json").getInputStream()) {
            JsonNode control = mapper.readTree(input);
            LocalDate date = LocalDate.parse(control.required("sample_date").asText());
            LocalDateTime start = date.atTime(12, 40);
            var events = new ArrayList<Event>();
            for (JsonNode row : control.required("rows")) {
                var text = new StringBuilder(row.required("first_code").asText());
                row.path("application_codes").forEach(code -> text.append(' ').append(code.asText()));
                text.append(' ').append(row.required("message_summary").asText());
                String label = row.path("reference_token").asText("");
                events.add(EventParser.parse(scope(), date.atTime(LocalTime.parse(row.required("at").asText())),
                        "sheet:" + row.required("sheet_row").asInt(), null, text.toString(),
                        label.matches("REF_[A-Z]+") ? label : null));
            }
            return Batch.complete(start, start.plusMinutes(5), events);
        }
    }
}
