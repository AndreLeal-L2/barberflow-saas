import { defineConfig } from '@playwright/test';
import base from './playwright.config';

if (!Array.isArray(base.webServer) || base.webServer.length !== 2) {
  throw new Error('The restricted profile requires the isolated API and Angular servers.');
}
const [api, frontend] = base.webServer;

// Reuse every browser assertion. Only the local database login changes.
export default defineConfig({
  ...base,
  webServer: [
    {
      ...api,
      command:
        'java -jar target/backend-0.0.1-SNAPSHOT.jar --server.port=18080 ' +
        '--spring.datasource.url=jdbc:postgresql://127.0.0.1:5433/barberflow_e2e ' +
        '--spring.datasource.username=compasso_runtime_test ' +
        '--spring.datasource.password=barberflow_e2e --spring.flyway.enabled=false',
      url: 'http://127.0.0.1:18080/actuator/health',
      env: {
        ...api.env,
        BARBERFLOW_DATABASE_USERNAME: 'compasso_runtime_test',
        BARBERFLOW_API_PORT: '18080',
        SPRING_FLYWAY_ENABLED: 'false',
      },
    },
    {
      ...frontend,
      env: { ...frontend.env, BARBERFLOW_E2E_API_PORT: '18080' },
    },
  ],
});
