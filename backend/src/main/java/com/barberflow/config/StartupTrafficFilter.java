package com.barberflow.config;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import org.springframework.boot.availability.AvailabilityChangeEvent;
import org.springframework.boot.availability.ReadinessState;
import org.springframework.boot.context.event.ApplicationFailedEvent;
import org.springframework.context.annotation.Profile;
import org.springframework.context.event.ContextClosedEvent;
import org.springframework.context.event.EventListener;
import org.springframework.core.Ordered;
import org.springframework.core.annotation.Order;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

/** Hold the first request while a container's open port precedes application readiness. */
@Component
@Profile("vercel")
@Order(Ordered.HIGHEST_PRECEDENCE)
class StartupTrafficFilter extends OncePerRequestFilter {
    private final CompletableFuture<Boolean> startup = new CompletableFuture<>();

    @EventListener
    @Order(Ordered.LOWEST_PRECEDENCE)
    void onReadiness(AvailabilityChangeEvent<ReadinessState> event) {
        if (event.getState() == ReadinessState.ACCEPTING_TRAFFIC) {
            startup.complete(true);
        }
    }

    @EventListener({ApplicationFailedEvent.class, ContextClosedEvent.class})
    void onStartupStopped() {
        startup.complete(false);
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response,
            FilterChain chain) throws ServletException, IOException {
        try {
            if (startup.get(30, TimeUnit.SECONDS)) {
                chain.doFilter(request, response);
                return;
            }
        } catch (InterruptedException exception) {
            Thread.currentThread().interrupt();
        } catch (TimeoutException | java.util.concurrent.ExecutionException exception) {
            // A failed or stalled startup remains unavailable; never report false health.
        }
        response.sendError(HttpServletResponse.SC_SERVICE_UNAVAILABLE);
    }
}
