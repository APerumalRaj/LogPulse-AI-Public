package io.logpulse;

import jakarta.servlet.DispatcherType;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.net.InetAddress;
import java.net.UnknownHostException;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.boot.web.context.WebServerApplicationContext;
import org.springframework.boot.web.server.WebServerFactoryCustomizer;
import org.springframework.boot.web.servlet.server.ConfigurableServletWebServerFactory;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.event.EventListener;
import org.springframework.http.HttpMethod;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.security.web.csrf.CsrfFilter;
import org.springframework.web.filter.OncePerRequestFilter;

@Configuration
class LocalWeb {
    @Bean
    WebServerFactoryCustomizer<ConfigurableServletWebServerFactory> bindAddress(
            @org.springframework.beans.factory.annotation.Value("${logpulse.bind-address:127.0.0.1}") String bindAddr)
            throws UnknownHostException {
        InetAddress addr = InetAddress.getByName(bindAddr == null || bindAddr.isBlank() ? "127.0.0.1" : bindAddr.trim());
        return server -> server.setAddress(addr);
    }

    @EventListener
    public void ready(ApplicationReadyEvent ready) {
        if (ready.getApplicationContext() instanceof WebServerApplicationContext web) {
            System.out.println("LogPulse ready | http://127.0.0.1:" + web.getWebServer().getPort() + "/");
        }
    }

    @Bean
    SecurityFilterChain security(
            HttpSecurity http,
            @org.springframework.beans.factory.annotation.Value("${logpulse.bind-address:127.0.0.1}") String bindAddr,
            @org.springframework.beans.factory.annotation.Value("${logpulse.allowed-hosts:}") String allowedHosts) throws Exception {
        return http.csrf(csrf -> csrf.ignoringRequestMatchers("/lab-admin/**"))
                .addFilterBefore(new LocalRequests(bindAddr, allowedHosts), CsrfFilter.class)
                .headers(headers -> headers.contentSecurityPolicy(csp -> csp.policyDirectives(
                        "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'")))
                .authorizeHttpRequests(routes -> routes
                        .dispatcherTypeMatchers(DispatcherType.ERROR).permitAll()
                        .requestMatchers(HttpMethod.GET, "/", "/index.html", "/app.css", "/app.js", "/pulse.svg",
                                "/api/dashboard", "/api/events", "/api/monitor/lifecycle", "/api/rules", "/api/mail/history",
                                "/api/health", "/api/history", "/api/recon", "/api/sites/**", "/api/inia/status",
                                "/api/lab/**").permitAll()
                        .requestMatchers(HttpMethod.POST, "/api/check", "/api/incidents/*/review/*",
                                "/api/monitor/connect", "/api/monitor/disconnect",
                                "/api/incidents/*/explain", "/api/incidents/*/alert-mail", "/api/incidents/*/reassess",
                                "/api/triage/*/*/*/investigate",
                                "/api/triage/*/*/*/evidence",
                                "/api/triage/*/*/*/inaia/*/*", "/api/triage/*/*/*/draft/*/*",
                                "/api/rules", "/api/rules/*/delete",
                                "/api/recon/run", "/api/sites/*/ingest", "/api/inia/check").permitAll()
                        .requestMatchers(HttpMethod.GET, "/lab-admin/**").permitAll()
                        .requestMatchers(HttpMethod.POST, "/lab-admin/**").permitAll()
                        .anyRequest().denyAll())
                .build();
    }

    static final class LocalRequests extends OncePerRequestFilter {
        private static final java.util.regex.Pattern SAFE_HOST =
                java.util.regex.Pattern.compile("^[a-zA-Z0-9._-]+(:[0-9]{1,5})?$");
        private final boolean allowAnyHost;
        private final java.util.Set<String> extraHosts;

        LocalRequests(String bindAddr, String allowedHosts) {
            String raw = allowedHosts == null ? "" : allowedHosts.trim();
            boolean wildcard = "*".equals(raw) || "0.0.0.0".equals(bindAddr == null ? "" : bindAddr.trim()) && raw.isEmpty();
            this.allowAnyHost = wildcard;
            if (raw.isEmpty() || "*".equals(raw)) {
                this.extraHosts = java.util.Set.of();
            } else {
                this.extraHosts = java.util.Arrays.stream(raw.split("[,;\\s]+"))
                        .map(String::trim)
                        .filter(s -> !s.isEmpty())
                        .map(String::toLowerCase)
                        .collect(java.util.stream.Collectors.toSet());
            }
        }

        private boolean isAllowedHost(String host, String suffix) {
            if (host == null || host.isBlank() || !SAFE_HOST.matcher(host).matches()) return false;
            if (("127.0.0.1" + suffix).equals(host) || ("localhost" + suffix).equals(host)) return true;
            if (allowAnyHost) return true;
            String lower = host.toLowerCase();
            int colon = lower.indexOf(':');
            String hostOnly = colon > 0 ? lower.substring(0, colon) : lower;
            return extraHosts.contains(lower) || extraHosts.contains(hostOnly);
        }

        @Override protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response,
                                                 FilterChain chain) throws IOException, ServletException {
            String host = request.getHeader("Host");
            String suffix = request.getLocalPort() == 80 ? "" : ":" + request.getLocalPort();
            String origin = request.getHeader("Origin");
            boolean write = "POST".equals(request.getMethod());
            String fetch = request.getHeader("Sec-Fetch-Site");
            boolean originValid = origin == null
                    ? !write
                    : (("http://" + host).equals(origin) || ("https://" + host).equals(origin));
            if (!isAllowedHost(host, suffix)
                    || !originValid
                    || (write && fetch != null && !"same-origin".equals(fetch))) {
                response.setStatus(403);
                return;
            }
            // Mutations accept only a route, except bounded JSON payloads on /api/rules, /api/recon/run, /api/sites/*/ingest, /api/inia/check.
            String uri = request.getRequestURI();
            boolean ingestPost = write && uri.startsWith("/api/sites/") && uri.endsWith("/ingest");
            boolean labAdminPost = write && uri.startsWith("/lab-admin/");
            boolean jsonPost = write && ("/api/rules".equals(uri) || "/api/recon/run".equals(uri)
                    || "/api/inia/check".equals(uri) || ingestPost || labAdminPost);
            long maxBytes = ingestPost ? 262_144L : 16_384L;
            if (write && (request.getQueryString() != null
                    || (!jsonPost && (request.getContentLengthLong() > 0 || request.getHeader("Transfer-Encoding") != null))
                    || (jsonPost && request.getContentLengthLong() > maxBytes))) {
                response.setStatus(400);
                return;
            }
            response.setHeader("Referrer-Policy", "same-origin");
            chain.doFilter(request, response);
        }
    }
}
