package com.example.billing;

import java.nio.file.Files;
import java.nio.file.Path;

/** Nightly report writer. */
public class ReportJob {
    private final Path outputDir;

    public ReportJob(Path outputDir) {
        this.outputDir = outputDir;
    }

    public void writeReport(String name, byte[] payload) throws Exception {
        Path target = outputDir.resolve(name);
        Files.write(target, payload);
    }
}
