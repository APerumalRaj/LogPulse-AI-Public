# Multi-stage build so `docker compose up --build` works cleanly from source (no prebuilt JAR needed)
FROM maven:3.9-eclipse-temurin-21 AS build
WORKDIR /build
COPY fixtures /build/fixtures
COPY logpulse-connected/pom.xml /build/logpulse-connected/pom.xml
COPY logpulse-connected/src /build/logpulse-connected/src
WORKDIR /build/logpulse-connected
RUN mvn -q -B package -DskipTests

FROM eclipse-temurin:21-jre-alpine
WORKDIR /app
COPY --from=build /build/logpulse-connected/target/logpulse-connected-1.0.0.jar /app/logpulse.jar
COPY samples /app/samples
ENV SERVER_PORT=8787 \
    LOGPULSE_BIND_ADDRESS=0.0.0.0 \
    LOGPULSE_ALLOWED_HOSTS=* \
    LOGPULSE_PUBLIC_URL=http://127.0.0.1:8787/ \
    LP_SYNTHETIC_SITE=ALPHA \
    LP_INIA_URL=""
EXPOSE 8787
HEALTHCHECK --interval=15s --timeout=5s --retries=4 \
  CMD wget -qO- http://127.0.0.1:8787/api/health | grep -q '"status":"UP"' || exit 1
ENTRYPOINT ["java", "-jar", "/app/logpulse.jar", "--server.port=8787", "--logpulse.mode=SYNTHETIC"]
