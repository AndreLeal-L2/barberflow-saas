package com.barberflow.config;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.concurrent.atomic.AtomicBoolean;
import org.junit.jupiter.api.Test;
import org.springframework.boot.availability.AvailabilityChangeEvent;
import org.springframework.boot.availability.ReadinessState;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;

class StartupTrafficFilterTest {
    @Test
    void preservesAnUnhealthyResponseAfterStartup() throws Exception {
        var filter = new StartupTrafficFilter();
        filter.onReadiness(new AvailabilityChangeEvent<>(this, ReadinessState.ACCEPTING_TRAFFIC));
        var response = new MockHttpServletResponse();

        filter.doFilter(new MockHttpServletRequest("GET", "/actuator/health"), response,
                (request, outgoing) -> {
                    ((jakarta.servlet.http.HttpServletResponse) outgoing).setStatus(503);
                    outgoing.getWriter().write("{\"status\":\"DOWN\"}");
                });

        assertThat(response.getStatus()).isEqualTo(503);
        assertThat(response.getContentAsString()).isEqualTo("{\"status\":\"DOWN\"}");
    }

    @Test
    void doesNotDispatchTrafficWhenStartupFailed() throws Exception {
        var filter = new StartupTrafficFilter();
        filter.onStartupStopped();
        var dispatched = new AtomicBoolean();
        var response = new MockHttpServletResponse();

        filter.doFilter(new MockHttpServletRequest("GET", "/api/auth/csrf"), response,
                (request, outgoing) -> dispatched.set(true));

        assertThat(dispatched).isFalse();
        assertThat(response.getStatus()).isEqualTo(503);
    }
}
