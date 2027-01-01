package com.example.billing;

import com.example.billing.config.PoolSettings;
import java.io.InputStream;
import java.util.Properties;

public class TimeoutSettingsLoader {
    public static PoolSettings load(String resource) throws Exception {
        Properties props = new Properties();
        try (InputStream in = TimeoutSettingsLoader.class.getResourceAsStream(resource)) {
            if (in == null) throw new IllegalStateException("missing " + resource);
            props.load(in);
        }
        int max = Integer.parseInt(props.getProperty("billing.pool.maxSize", "4"));
        int timeout = Integer.parseInt(props.getProperty("billing.pool.connectionTimeoutMs", "2000"));
        return new PoolSettings(max, timeout);
    }
}
