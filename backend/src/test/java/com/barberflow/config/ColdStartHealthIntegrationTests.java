package com.barberflow.config;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.fail;

import com.barberflow.BarberFlowApiApplication;
import jakarta.servlet.ServletRequestEvent;
import jakarta.servlet.ServletRequestListener;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import org.junit.jupiter.api.Test;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.boot.web.server.context.WebServerInitializedEvent;
import org.springframework.boot.web.servlet.ServletContextInitializer;
import org.springframework.context.ApplicationListener;
import org.springframework.context.annotation.Bean;
import org.testcontainers.postgresql.PostgreSQLContainer;

class ColdStartHealthIntegrationTests {
    @Test
    void firstHealthRequestWaitsForStartupInsteadOfReturning503() throws Exception {
        try (var database = new PostgreSQLContainer("postgres:17-alpine")
                .withDatabaseName("barberflow_e2e")
                .withUsername("barberflow_e2e").withPassword("barberflow_e2e")) {
            database.start();
            var listening = new CompletableFuture<Integer>();
            var finishStartup = new CountDownLatch(1);
            var requestEntered = new CountDownLatch(1);
            var application = new SpringApplication(BarberFlowApiApplication.class, ProbeConfiguration.class);
            application.addInitializers(context -> context.getBeanFactory()
                    .registerSingleton("requestEntered", requestEntered));
            application.addListeners((ApplicationListener<WebServerInitializedEvent>) event -> {
                listening.complete(event.getWebServer().getPort());
                try {
                    if (!finishStartup.await(30, TimeUnit.SECONDS)) {
                        throw new IllegalStateException("Test did not release application startup");
                    }
                } catch (InterruptedException exception) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException(exception);
                }
            });
            try (var executor = Executors.newSingleThreadExecutor()) {
                var startup = executor.submit(() -> application.run(
                        "--spring.profiles.active=vercel", "--server.address=127.0.0.1", "--server.port=0",
                        "--spring.datasource.url=" + database.getJdbcUrl(),
                        "--spring.datasource.username=barberflow_e2e",
                        "--spring.datasource.password=barberflow_e2e",
                        "--management.endpoint.health.probes.enabled=true",
                        "--app.mail.outbox-poll-delay=3600000", "--app.booking.data-retention-cron=-"));
                try {
                    int port = listening.get(30, TimeUnit.SECONDS);
                    var first = HttpClient.newHttpClient().sendAsync(HttpRequest.newBuilder(
                            URI.create("http://127.0.0.1:" + port + "/actuator/health")).build(),
                            HttpResponse.BodyHandlers.ofString());
                    assertThat(requestEntered.await(10, TimeUnit.SECONDS)).isTrue();
                    try {
                        var premature = first.get(1, TimeUnit.SECONDS);
                        fail("First health request escaped before startup completed: HTTP %s %s",
                                premature.statusCode(), premature.body());
                    } catch (TimeoutException expected) {
                        // The startup event, rather than a retry, must release this same HTTP request.
                    }
                    finishStartup.countDown();
                    startup.get(30, TimeUnit.SECONDS);
                    var response = first.get(10, TimeUnit.SECONDS);
                    assertThat(response.statusCode()).isEqualTo(200);
                    assertThat(response.body()).contains("\"status\":\"UP\"");
                } finally {
                    finishStartup.countDown();
                    startup.get(30, TimeUnit.SECONDS).close();
                }
            }
        }
    }

    @TestConfiguration(proxyBeanMethods = false)
    static class ProbeConfiguration {
        @Bean
        ServletContextInitializer observeFirstRequest(CountDownLatch requestEntered) {
            return servletContext -> servletContext.addListener(new ServletRequestListener() {
                @Override
                public void requestInitialized(ServletRequestEvent event) {
                    requestEntered.countDown();
                }
            });
        }
    }
}
