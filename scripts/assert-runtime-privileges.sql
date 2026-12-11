-- Read-only assertion against active JDBC connections, not the SQL editor's own login.
-- Probe the intended deployment immediately before running it to open a connection.
-- A dedicated application name distinguishes the new runtime from protected legacy deployments.
DO $$
DECLARE
    target_application text;
    runtime_role text;
    app_table text;
    privilege_name text;
    connections_found boolean := false;
BEGIN
    IF EXISTS (SELECT FROM pg_stat_activity WHERE application_name = 'compasso-runtime') THEN
        target_application := 'compasso-runtime';
    ELSE
        target_application := 'PostgreSQL JDBC Driver';
    END IF;

    FOR runtime_role IN
        SELECT DISTINCT usename FROM pg_stat_activity
        WHERE datname = current_database() AND application_name = target_application
    LOOP
        connections_found := true;
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = runtime_role AND
                (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)) THEN
            RAISE EXCEPTION 'Runtime role % has administrative privileges', runtime_role;
        END IF;
        IF has_schema_privilege(runtime_role, 'public', 'CREATE') THEN
            RAISE EXCEPTION 'Runtime role % can create public schema objects', runtime_role;
        END IF;
        FOREACH app_table IN ARRAY ARRAY[
            'account_action_tokens','app_users','availability_rules','barbers',
            'barbershop_images','barbershop_services','barbershops','blocked_times',
            'bookings','notification_outbox','request_rate_limits','spring_session',
            'spring_session_attributes'
        ] LOOP
            IF EXISTS (SELECT FROM pg_tables WHERE schemaname = 'public'
                    AND tablename = app_table AND tableowner = runtime_role) THEN
                RAISE EXCEPTION 'Runtime role % owns table %', runtime_role, app_table;
            END IF;
            FOREACH privilege_name IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE'] LOOP
                IF NOT has_table_privilege(runtime_role, 'public.' || app_table, privilege_name) THEN
                    RAISE EXCEPTION 'Runtime role % lacks % on %', runtime_role, privilege_name, app_table;
                END IF;
            END LOOP;
            IF has_table_privilege(runtime_role, 'public.' || app_table, 'TRUNCATE,REFERENCES,TRIGGER') THEN
                RAISE EXCEPTION 'Runtime role % has unnecessary privileges on %', runtime_role, app_table;
            END IF;
        END LOOP;
        IF has_table_privilege(runtime_role, 'public.flyway_schema_history', 'INSERT,UPDATE,DELETE,TRUNCATE') THEN
            RAISE EXCEPTION 'Runtime role % can modify migration history', runtime_role;
        END IF;
    END LOOP;
    IF NOT connections_found THEN
        RAISE EXCEPTION 'Setup incomplete: probe the deployment to open a live JDBC connection';
    END IF;
END
$$;
