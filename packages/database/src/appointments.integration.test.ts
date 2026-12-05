import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import {
  appointmentRequestIdentity,
  requestAppointment,
} from "@chairly/domain";
import postgres from "postgres";
import {
  createDatabase,
  getOwnerPendingAppointments,
  PostgresAppointmentRequestRepository,
  resolveOwnerIdentity,
} from "./index";

const migrationDatabaseUrl = process.env.MIGRATION_DATABASE_URL;
const runtimeDatabaseUrl = process.env.DATABASE_URL;
const hasDatabaseEnvironment = Boolean(
  migrationDatabaseUrl && runtimeDatabaseUrl,
);

function futureLocalDate(daysFromNow: number): string {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + daysFromNow);
  return date.toISOString().slice(0, 10);
}

function secondSundayInMarch(year: number): number {
  const firstDay = new Date(Date.UTC(year, 2, 1)).getUTCDay();
  const firstSunday = 1 + ((7 - firstDay) % 7);
  return firstSunday + 7;
}

async function createFixture() {
  assert.ok(migrationDatabaseUrl);
  assert.ok(runtimeDatabaseUrl);

  const administrator = postgres(migrationDatabaseUrl, {
    prepare: false,
    max: 1,
  });
  const runtime = createDatabase(runtimeDatabaseUrl);
  const repository = new PostgresAppointmentRequestRepository(runtime.db);
  const tenants = [
    {
      id: randomUUID(),
      slug: `appointments-a-${randomUUID().slice(0, 8)}`,
      name: "Appointments A",
      ownerId: randomUUID(),
      serviceId: randomUUID(),
      locationId: randomUUID(),
      staffId: randomUUID(),
      timeZone: "Africa/Lagos",
    },
    {
      id: randomUUID(),
      slug: `appointments-b-${randomUUID().slice(0, 8)}`,
      name: "Appointments B",
      ownerId: randomUUID(),
      serviceId: randomUUID(),
      locationId: randomUUID(),
      staffId: randomUUID(),
      timeZone: "America/New_York",
    },
  ] as const;

  async function deleteTenant(tenantId: string) {
    await administrator.begin(async (transaction) => {
      await transaction`select set_config('app.tenant_id', ${tenantId}, true)`;
      await transaction`delete from outbox_events where tenant_id = ${tenantId}`;
      await transaction`delete from audit_logs where tenant_id = ${tenantId}`;
      await transaction`delete from idempotency_keys where tenant_id = ${tenantId}`;
      await transaction`delete from appointment_events where tenant_id = ${tenantId}`;
      await transaction`delete from appointment_services where tenant_id = ${tenantId}`;
      await transaction`delete from appointments where tenant_id = ${tenantId}`;
      await transaction`delete from customers where tenant_id = ${tenantId}`;
      await transaction`delete from availability_exceptions where tenant_id = ${tenantId}`;
      await transaction`delete from weekly_availability where tenant_id = ${tenantId}`;
      await transaction`delete from staff_services where tenant_id = ${tenantId}`;
      await transaction`delete from service_locations where tenant_id = ${tenantId}`;
      await transaction`delete from services where tenant_id = ${tenantId}`;
      await transaction`delete from staff_members where tenant_id = ${tenantId}`;
      await transaction`delete from locations where tenant_id = ${tenantId}`;
      await transaction`delete from tenant_members where tenant_id = ${tenantId}`;
      await transaction`delete from booking_settings where tenant_id = ${tenantId}`;
      await transaction`delete from tenants where id = ${tenantId}`;
    });
  }

  async function countIdempotencyKey(tenantId: string, key: string) {
    return administrator.begin(async (transaction) => {
      await transaction`select set_config('app.tenant_id', ${tenantId}, true)`;
      const rows = await transaction<{ count: number }[]>`
        select count(*)::int as count
        from idempotency_keys
        where tenant_id = ${tenantId}
          and key = ${key}
      `;
      return rows[0]?.count ?? 0;
    });
  }

  async function cleanup() {
    try {
      for (const tenant of tenants) {
        await deleteTenant(tenant.id);
        await administrator`delete from users where id = ${tenant.ownerId}`;
      }
    } finally {
      await Promise.all([administrator.end(), runtime.client.end()]);
    }
  }

  try {
    for (const tenant of tenants) {
      await administrator`
        insert into users (id, oidc_issuer, oidc_subject, email, display_name)
        values (
          ${tenant.ownerId},
          'appointments-integration-test',
          ${tenant.ownerId},
          ${`${tenant.ownerId}@example.test`},
          'Appointment Test Owner'
        )
      `;

      await administrator.begin(async (transaction) => {
        await transaction`select set_config('app.tenant_id', ${tenant.id}, true)`;
        await transaction`
          insert into tenants (
            id,
            created_by_user_id,
            slug,
            display_name,
            status,
            is_published,
            policy_version
          ) values (
            ${tenant.id},
            ${tenant.ownerId},
            ${tenant.slug},
            ${tenant.name},
            'active',
            true,
            'integration-v1'
          )
        `;
        await transaction`
          insert into tenant_members
            (tenant_id, user_id, role, status, accepted_at)
          values (${tenant.id}, ${tenant.ownerId}, 'owner', 'active', now())
        `;
        await transaction`
          insert into booking_settings (
            tenant_id,
            slot_interval_minutes,
            minimum_lead_minutes,
            booking_horizon_days
          ) values (${tenant.id}, 5, 0, 730)
        `;
        await transaction`
          insert into locations (
            id,
            tenant_id,
            name,
            address_line_1,
            city,
            country_code,
            time_zone,
            is_primary,
            is_active
          ) values (
            ${tenant.locationId},
            ${tenant.id},
            'Primary studio',
            'Synthetic address',
            'Lagos',
            'NG',
            ${tenant.timeZone},
            true,
            true
          )
        `;
        await transaction`
          insert into staff_members
            (id, tenant_id, display_name, is_active)
          values (${tenant.staffId}, ${tenant.id}, 'Assigned professional', true)
        `;
        await transaction`
          insert into services (
            id,
            tenant_id,
            name,
            duration_minutes,
            buffer_before_minutes,
            buffer_after_minutes,
            price_minor,
            currency,
            is_active
          ) values (
            ${tenant.serviceId},
            ${tenant.id},
            'Identical service',
            60,
            15,
            15,
            2500000,
            'NGN',
            true
          )
        `;
        await transaction`
          insert into service_locations (tenant_id, service_id, location_id)
          values (${tenant.id}, ${tenant.serviceId}, ${tenant.locationId})
        `;
        await transaction`
          insert into staff_services (tenant_id, staff_id, service_id)
          values (${tenant.id}, ${tenant.staffId}, ${tenant.serviceId})
        `;
        await transaction`
          insert into weekly_availability (
            tenant_id,
            location_id,
            staff_id,
            day_of_week,
            starts_local_at,
            ends_local_at
          )
          select
            ${tenant.id},
            ${tenant.locationId},
            ${tenant.staffId},
            day_of_week,
            time '08:00',
            time '18:00'
          from generate_series(0, 6) as day_of_week
        `;
      });
    }
  } catch (error) {
    await cleanup();
    throw error;
  }
  const [tenantA, tenantB] = tenants;
  return {
    administrator,
    runtime,
    repository,
    tenantA,
    tenantB,
    countIdempotencyKey,
    appointmentDate: futureLocalDate(30),
    cleanup,
  };
}

function bookingTest(
  name: string,
  scenario: (fixture: Awaited<ReturnType<typeof createFixture>>) => Promise<void>,
) {
  test(
    name,
    {
      skip: hasDatabaseEnvironment
        ? false
        : "PostgreSQL test URLs are not configured",
    },
    async () => {
      const fixture = await createFixture();
      try {
        await scenario(fixture);
      } finally {
        await fixture.cleanup();
      }
    },
  );
}

bookingTest(
  "resolves owner identity and rejects an unknown identity",
  async ({
    runtime,
    tenantA,
  }) => {
    assert.deepEqual(
      await resolveOwnerIdentity(
        runtime.db,
        "appointments-integration-test",
        tenantA.ownerId,
      ),
      { userId: tenantA.ownerId, tenantId: tenantA.id },
    );
    assert.equal(
      await resolveOwnerIdentity(
        runtime.db,
        "appointments-integration-test",
        randomUUID(),
      ),
      null,
    );
  },
);

bookingTest(
  "replays tenant-scoped idempotency keys, normalizes retries, and rejects changed requests",
  async ({
    administrator,
    repository,
    tenantA,
    tenantB,
    countIdempotencyKey,
    appointmentDate,
  }) => {
    const tenantAIdempotencyKey = randomUUID();
    const identicalCustomer = {
      customerName: "  Ada Okafor  ",
      contactDetail: "Ada@Example.test",
      preferredTime: `${appointmentDate}T10:30`,
    };
    const [resultA, resultB] = await Promise.all([
      requestAppointment(repository, {
        tenantSlug: tenantA.slug,
        serviceId: tenantA.serviceId,
        ...identicalCustomer,
        idempotencyKey: tenantAIdempotencyKey,
        requestId: randomUUID(),
      }),
      requestAppointment(repository, {
        tenantSlug: tenantB.slug,
        serviceId: tenantB.serviceId,
        ...identicalCustomer,
        idempotencyKey: randomUUID(),
        requestId: randomUUID(),
      }),
    ]);

    assert.equal(resultA.ok, true);
    assert.equal(resultB.ok, true);

    const expiredTenantAKey = `expired:${randomUUID()}`;
    const expiredTenantBKey = `expired:${randomUUID()}`;
    for (const [tenant, key] of [
      [tenantA, expiredTenantAKey],
      [tenantB, expiredTenantBKey],
    ] as const) {
      await administrator.begin(async (transaction) => {
        await transaction`select set_config('app.tenant_id', ${tenant.id}, true)`;
        await transaction`
          insert into idempotency_keys (
            tenant_id,
            key,
            request_hash,
            expires_at
          ) values (
            ${tenant.id},
            ${key},
            ${randomUUID()},
            now() - interval '1 minute'
          )
        `;
      });
    }

    const replayA = await requestAppointment(repository, {
      tenantSlug: tenantA.slug,
      serviceId: tenantA.serviceId,
      ...identicalCustomer,
      idempotencyKey: tenantAIdempotencyKey,
      requestId: randomUUID(),
    });
    assert.ok(resultA.ok);
    assert.equal(resultA.outcome, "created");
    assert.ok(replayA.ok);
    assert.deepEqual(replayA, {
      ok: true,
      appointment: resultA.appointment,
      outcome: "duplicate",
    });
    assert.equal(await countIdempotencyKey(tenantA.id, expiredTenantAKey), 0);
    assert.equal(await countIdempotencyKey(tenantB.id, expiredTenantBKey), 1);

    const normalizedDuplicateA = await requestAppointment(repository, {
      tenantSlug: tenantA.slug,
      serviceId: tenantA.serviceId,
      customerName: "ada   okafor",
      contactDetail: "  ada@example.TEST ",
      preferredTime: identicalCustomer.preferredTime,
      idempotencyKey: randomUUID(),
      requestId: randomUUID(),
    });
    assert.deepEqual(normalizedDuplicateA, replayA);

    const mismatchedReplay = await requestAppointment(repository, {
      tenantSlug: tenantA.slug,
      serviceId: tenantA.serviceId,
      ...identicalCustomer,
      customerName: "A different customer",
      idempotencyKey: tenantAIdempotencyKey,
      requestId: randomUUID(),
    });
    assert.deepEqual(mismatchedReplay, {
      ok: false,
      reason: "idempotency_conflict",
    });

    // Expire both transport and normalized-content receipts. Active rows
    // still identify the original request, including normalized retries.
    await administrator.begin(async (transaction) => {
      await transaction`select set_config('app.tenant_id', ${tenantA.id}, true)`;
      await transaction`update idempotency_keys set expires_at = now() - interval '1 minute'
        where tenant_id = ${tenantA.id}`;
    });
    const expiredNormalizedRetry = await requestAppointment(repository, {
      tenantSlug: tenantA.slug,
      serviceId: tenantA.serviceId,
      ...identicalCustomer,
      customerName: "ada   okafor",
      contactDetail: "  ada@example.TEST ",
      idempotencyKey: randomUUID(),
      requestId: randomUUID(),
    });
    assert.deepEqual(expiredNormalizedRetry, replayA);
  },
);

bookingTest(
  "creates distinct-time bookings and rejects buffered overlap in both database timezones",
  async ({
    administrator,
    repository,
    tenantA,
    tenantB,
    appointmentDate,
  }) => {
    const tenantAIdempotencyKey = randomUUID();
    const identicalCustomer = {
      customerName: "  Ada Okafor  ",
      contactDetail: "Ada@Example.test",
      preferredTime: `${appointmentDate}T10:30`,
    };
    const [resultA, resultB] = await Promise.all([
      requestAppointment(repository, {
        tenantSlug: tenantA.slug,
        serviceId: tenantA.serviceId,
        ...identicalCustomer,
        idempotencyKey: tenantAIdempotencyKey,
        requestId: randomUUID(),
      }),
      requestAppointment(repository, {
        tenantSlug: tenantB.slug,
        serviceId: tenantB.serviceId,
        ...identicalCustomer,
        idempotencyKey: randomUUID(),
        requestId: randomUUID(),
      }),
    ]);

    assert.equal(resultA.ok, true);
    assert.equal(resultB.ok, true);

    const distinctTimeA = await requestAppointment(repository, {
      tenantSlug: tenantA.slug,
      serviceId: tenantA.serviceId,
      ...identicalCustomer,
      preferredTime: `${appointmentDate}T09:00`,
      idempotencyKey: randomUUID(),
      requestId: randomUUID(),
    });
    assert.equal(distinctTimeA.ok && distinctTimeA.outcome, "created");
    assert.notEqual(
      distinctTimeA.ok ? distinctTimeA.appointment.id : null,
      resultA.ok ? resultA.appointment.id : null,
    );

    // Exercise the database exclusion guard directly, independent of the
    // service-layer recheck, under both UTC and a DST-observing session.
    for (const timeZone of ["UTC", "America/New_York"]) {
      for (const status of ["pending", "confirmed"]) {
        await assert.rejects(
          administrator.begin(async (transaction) => {
            await transaction`select set_config('TimeZone', ${timeZone}, true)`;
            await transaction`select set_config('app.tenant_id', ${tenantA.id}, true)`;
            // 09:00 appointment ends at 10:00; extending its buffer to
            // 10:31 conflicts with the 10:30 request without moving either.
            await transaction`
              update appointments
              set buffer_after_minutes_snapshot = 31, status = ${status}
              where tenant_id = ${tenantA.id}
                and id = ${distinctTimeA.ok ? distinctTimeA.appointment.id : null}
            `;
          }),
          (error: unknown) =>
            error instanceof postgres.PostgresError && error.code === "23P01",
        );
      }
    }
  },
);

bookingTest(
  "serializes simultaneous identical requests with independent keys",
  async ({
    repository,
    tenantA,
    appointmentDate,
  }) => {
    const simultaneousCommand = {
      tenantSlug: tenantA.slug,
      serviceId: tenantA.serviceId,
      customerName: "Concurrent duplicate",
      contactDetail: "concurrent-duplicate@example.test",
      preferredTime: `${appointmentDate}T16:00`,
    };
    const simultaneousResults = await Promise.all([
      requestAppointment(repository, {
        ...simultaneousCommand,
        idempotencyKey: randomUUID(),
        requestId: randomUUID(),
      }),
      requestAppointment(repository, {
        ...simultaneousCommand,
        idempotencyKey: randomUUID(),
        requestId: randomUUID(),
      }),
    ]);
    assert.deepEqual(
      simultaneousResults.map((result) => result.ok && result.outcome).sort(),
      ["created", "duplicate"],
    );
    assert.equal(
      new Set(
        simultaneousResults.flatMap((result) =>
          result.ok ? [result.appointment.id] : [],
        ),
      ).size,
      1,
    );
  },
);

bookingTest(
  "owner inbox preserves booking snapshots and isolates tenants",
  async ({
    runtime,
    repository,
    tenantA,
    tenantB,
    appointmentDate,
  }) => {
    const tenantAIdempotencyKey = randomUUID();
    const identicalCustomer = {
      customerName: "  Ada Okafor  ",
      contactDetail: "Ada@Example.test",
      preferredTime: `${appointmentDate}T10:30`,
    };
    const [resultA, resultB] = await Promise.all([
      requestAppointment(repository, {
        tenantSlug: tenantA.slug,
        serviceId: tenantA.serviceId,
        ...identicalCustomer,
        idempotencyKey: tenantAIdempotencyKey,
        requestId: randomUUID(),
      }),
      requestAppointment(repository, {
        tenantSlug: tenantB.slug,
        serviceId: tenantB.serviceId,
        ...identicalCustomer,
        idempotencyKey: randomUUID(),
        requestId: randomUUID(),
      }),
    ]);

    assert.equal(resultA.ok, true);
    assert.equal(resultB.ok, true);

    const distinctTimeA = await requestAppointment(repository, {
      tenantSlug: tenantA.slug,
      serviceId: tenantA.serviceId,
      ...identicalCustomer,
      preferredTime: `${appointmentDate}T09:00`,
      idempotencyKey: randomUUID(),
      requestId: randomUUID(),
    });
    assert.equal(distinctTimeA.ok && distinctTimeA.outcome, "created");
    assert.notEqual(
      distinctTimeA.ok ? distinctTimeA.appointment.id : null,
      resultA.ok ? resultA.appointment.id : null,
    );

    const simultaneousCommand = {
      tenantSlug: tenantA.slug,
      serviceId: tenantA.serviceId,
      customerName: "Concurrent duplicate",
      contactDetail: "concurrent-duplicate@example.test",
      preferredTime: `${appointmentDate}T16:00`,
    };
    const simultaneousResults = await Promise.all([
      requestAppointment(repository, {
        ...simultaneousCommand,
        idempotencyKey: randomUUID(),
        requestId: randomUUID(),
      }),
      requestAppointment(repository, {
        ...simultaneousCommand,
        idempotencyKey: randomUUID(),
        requestId: randomUUID(),
      }),
    ]);
    assert.deepEqual(
      simultaneousResults.map((result) => result.ok && result.outcome).sort(),
      ["created", "duplicate"],
    );
    assert.equal(
      new Set(
        simultaneousResults.flatMap((result) =>
          result.ok ? [result.appointment.id] : [],
        ),
      ).size,
      1,
    );

    const [pendingA, pendingB] = await Promise.all([
      getOwnerPendingAppointments(runtime.db, tenantA.ownerId, tenantA.id),
      getOwnerPendingAppointments(runtime.db, tenantB.ownerId, tenantB.id),
    ]);
    assert.ok(pendingA);
    assert.ok(pendingB);
    assert.equal(pendingA.appointments.length, 3);
    assert.equal(pendingB.appointments.length, 1);
    const originalPendingA = pendingA.appointments.find(
      (appointment) =>
        appointment.customerContact === identicalCustomer.contactDetail &&
        appointment.preferredTime === identicalCustomer.preferredTime,
    );
    assert.ok(originalPendingA);
    assert.ok(Number.isFinite(originalPendingA.createdAt.getTime()));
    assert.deepEqual(
      {
        service: originalPendingA.serviceName,
        preferredTime: originalPendingA.preferredTime,
        customerName: originalPendingA.customerName,
        customerContact: originalPendingA.customerContact,
        status: originalPendingA.status,
      },
      {
        service: "Identical service",
        preferredTime: `${appointmentDate}T10:30`,
        customerName: "  Ada Okafor  ",
        customerContact: "Ada@Example.test",
        status: "pending",
      },
    );
    assert.notEqual(
      pendingA.appointments[0]?.id,
      pendingB.appointments[0]?.id,
    );
    assert.equal(
      await getOwnerPendingAppointments(
        runtime.db,
        tenantB.ownerId,
        tenantA.id,
      ),
      null,
    );
  },
);

bookingTest(
  "rejects unknown tenant slugs",
  async ({
    repository,
    tenantA,
    appointmentDate,
  }) => {
    const unknownTenantResult = await requestAppointment(repository, {
      tenantSlug: `missing-${randomUUID().slice(0, 8)}`,
      serviceId: tenantA.serviceId,
      customerName: "No owner",
      contactDetail: "nobody@example.test",
      preferredTime: `${appointmentDate}T12:30`,
      idempotencyKey: randomUUID(),
      requestId: randomUUID(),
    });
    assert.deepEqual(unknownTenantResult, {
      ok: false,
      reason: "tenant_not_found",
    });
  },
);

bookingTest(
  "rejects past and beyond-horizon booking times",
  async ({
    repository,
    tenantA,
  }) => {
    for (const preferredTime of [
      `${futureLocalDate(-1)}T10:30`,
      `${futureLocalDate(731)}T10:30`,
    ]) {
      const policyFailure = await requestAppointment(repository, {
        tenantSlug: tenantA.slug,
        serviceId: tenantA.serviceId,
        customerName: "Policy boundary",
        contactDetail: `policy-${randomUUID()}@example.test`,
        preferredTime,
        idempotencyKey: randomUUID(),
        requestId: randomUUID(),
      });
      assert.deepEqual(policyFailure, {
        ok: false,
        reason: "invalid_preferred_time",
      });
    }
  },
);

bookingTest(
  "permits an availability exception and retries the same key after a slot failure",
  async ({
    administrator,
    repository,
    tenantA,
    appointmentDate,
  }) => {
    const retryableRequest = {
      tenantSlug: tenantA.slug,
      serviceId: tenantA.serviceId,
      customerName: "Outside hours",
      contactDetail: "outside-hours@example.test",
      preferredTime: `${appointmentDate}T19:00`,
      idempotencyKey: randomUUID(),
    };
    const outsideWeeklyHours = await requestAppointment(repository, {
      ...retryableRequest,
      requestId: randomUUID(),
    });
    assert.deepEqual(outsideWeeklyHours, {
      ok: false,
      reason: "slot_unavailable",
    });

    await administrator.begin(async (transaction) => {
      await transaction`select set_config('app.tenant_id', ${tenantA.id}, true)`;
      await transaction`
        insert into availability_exceptions (
          tenant_id,
          location_id,
          staff_id,
          kind,
          starts_at,
          ends_at
        ) values (
          ${tenantA.id},
          ${tenantA.locationId},
          ${tenantA.staffId},
          'available',
          (${`${appointmentDate}T18:30`}::text::timestamp at time zone 'Africa/Lagos'),
          (${`${appointmentDate}T20:30`}::text::timestamp at time zone 'Africa/Lagos')
        )
      `;
    });
    const availableException = await requestAppointment(repository, {
      ...retryableRequest,
      requestId: randomUUID(),
    });
    assert.equal(availableException.ok, true);
  },
);

bookingTest(
  "reclaims an expired fingerprint beyond the bounded cleanup batch",
  async ({
    administrator,
    repository,
    tenantA,
  }) => {
    const expiredFingerprintCommand = {
      tenantSlug: tenantA.slug,
      serviceId: tenantA.serviceId,
      customerName: "Expired fingerprint",
      contactDetail: "expired-fingerprint@example.test",
      preferredTime: `${futureLocalDate(31)}T10:30`,
    };
    const expiredFingerprintHash = createHash("sha256")
      .update(appointmentRequestIdentity(expiredFingerprintCommand))
      .digest("hex");
    const expiredFingerprintKey = `public-fingerprint:v1:${expiredFingerprintHash}`;
    const cleanupBlockerPrefix = `cleanup-blocker:${randomUUID()}:`;
    await administrator.begin(async (transaction) => {
      await transaction`select set_config('app.tenant_id', ${tenantA.id}, true)`;
      await transaction`
        insert into idempotency_keys (
          tenant_id,
          key,
          request_hash,
          expires_at
        )
        select
          ${tenantA.id},
          ${cleanupBlockerPrefix} || sequence::text,
          'expired-cleanup-blocker',
          now() - interval '2 days'
        from generate_series(1, 100) as sequence
      `;
      await transaction`
        insert into idempotency_keys (
          tenant_id,
          key,
          request_hash,
          expires_at
        ) values (
          ${tenantA.id},
          ${expiredFingerprintKey},
          ${expiredFingerprintHash},
          now() - interval '1 minute'
        )
      `;
    });
    const expiredFingerprintRetry = await requestAppointment(repository, {
      ...expiredFingerprintCommand,
      idempotencyKey: randomUUID(),
      requestId: randomUUID(),
    });
    assert.equal(
      expiredFingerprintRetry.ok && expiredFingerprintRetry.outcome,
      "created",
    );
  },
);

bookingTest(
  "rejects an overlapping service buffer and closed availability exception",
  async ({
    administrator,
    repository,
    tenantA,
    tenantB,
    appointmentDate,
  }) => {
    const tenantAIdempotencyKey = randomUUID();
    const identicalCustomer = {
      customerName: "  Ada Okafor  ",
      contactDetail: "Ada@Example.test",
      preferredTime: `${appointmentDate}T10:30`,
    };
    const [resultA, resultB] = await Promise.all([
      requestAppointment(repository, {
        tenantSlug: tenantA.slug,
        serviceId: tenantA.serviceId,
        ...identicalCustomer,
        idempotencyKey: tenantAIdempotencyKey,
        requestId: randomUUID(),
      }),
      requestAppointment(repository, {
        tenantSlug: tenantB.slug,
        serviceId: tenantB.serviceId,
        ...identicalCustomer,
        idempotencyKey: randomUUID(),
        requestId: randomUUID(),
      }),
    ]);

    assert.equal(resultA.ok, true);
    assert.equal(resultB.ok, true);

    const bufferConflict = await requestAppointment(repository, {
      tenantSlug: tenantA.slug,
      serviceId: tenantA.serviceId,
      customerName: "Buffer conflict",
      contactDetail: "buffer-conflict@example.test",
      preferredTime: `${appointmentDate}T11:35`,
      idempotencyKey: randomUUID(),
      requestId: randomUUID(),
    });
    assert.deepEqual(bufferConflict, {
      ok: false,
      reason: "slot_unavailable",
    });

    await administrator.begin(async (transaction) => {
      await transaction`select set_config('app.tenant_id', ${tenantA.id}, true)`;
      await transaction`
        insert into availability_exceptions (
          tenant_id,
          location_id,
          staff_id,
          kind,
          starts_at,
          ends_at
        ) values (
          ${tenantA.id},
          ${tenantA.locationId},
          ${tenantA.staffId},
          'closed',
          (${`${appointmentDate}T12:00`}::text::timestamp at time zone 'Africa/Lagos'),
          (${`${appointmentDate}T13:30`}::text::timestamp at time zone 'Africa/Lagos')
        )
      `;
    });
    const closedException = await requestAppointment(repository, {
      tenantSlug: tenantA.slug,
      serviceId: tenantA.serviceId,
      customerName: "Closed exception",
      contactDetail: "closed-exception@example.test",
      preferredTime: `${appointmentDate}T12:30`,
      idempotencyKey: randomUUID(),
      requestId: randomUUID(),
    });
    assert.deepEqual(closedException, {
      ok: false,
      reason: "slot_unavailable",
    });
  },
);

bookingTest(
  "rejects a nonexistent local time during the DST spring-forward gap",
  async ({
    repository,
    tenantB,
  }) => {
    const dstYear = new Date().getUTCFullYear() + 1;
    const dstGap = await requestAppointment(repository, {
      tenantSlug: tenantB.slug,
      serviceId: tenantB.serviceId,
      customerName: "DST gap",
      contactDetail: "dst-gap@example.test",
      preferredTime: `${dstYear}-03-${String(secondSundayInMarch(dstYear)).padStart(2, "0")}T02:30`,
      idempotencyKey: randomUUID(),
      requestId: randomUUID(),
    });
    assert.deepEqual(dstGap, {
      ok: false,
      reason: "invalid_preferred_time",
    });
  },
);

bookingTest(
  "serializes different customers racing for the same staff slot",
  async ({
    repository,
    tenantA,
    appointmentDate,
  }) => {
    const racingCommands = ["First Racer", "Second Racer"].map(
      (customerName) =>
        requestAppointment(repository, {
          tenantSlug: tenantA.slug,
          serviceId: tenantA.serviceId,
          customerName,
          contactDetail: `${customerName.replace(" ", ".")}@example.test`,
          preferredTime: `${appointmentDate}T14:00`,
          idempotencyKey: randomUUID(),
          requestId: randomUUID(),
        }),
    );
    const racingResults = await Promise.all(racingCommands);
    assert.equal(racingResults.filter((result) => result.ok).length, 1);
    assert.equal(
      racingResults.filter(
        (result) => !result.ok && result.reason === "slot_unavailable",
      ).length,
      1,
    );
  },
);

bookingTest(
  "database exclusion constraint rejects direct overlapping writes for both active statuses",
  async ({
    administrator,
    repository,
    tenantA,
    tenantB,
    appointmentDate,
  }) => {
    const tenantAIdempotencyKey = randomUUID();
    const identicalCustomer = {
      customerName: "  Ada Okafor  ",
      contactDetail: "Ada@Example.test",
      preferredTime: `${appointmentDate}T10:30`,
    };
    const [resultA, resultB] = await Promise.all([
      requestAppointment(repository, {
        tenantSlug: tenantA.slug,
        serviceId: tenantA.serviceId,
        ...identicalCustomer,
        idempotencyKey: tenantAIdempotencyKey,
        requestId: randomUUID(),
      }),
      requestAppointment(repository, {
        tenantSlug: tenantB.slug,
        serviceId: tenantB.serviceId,
        ...identicalCustomer,
        idempotencyKey: randomUUID(),
        requestId: randomUUID(),
      }),
    ]);

    assert.equal(resultA.ok, true);
    assert.equal(resultB.ok, true);

    const retryableRequest = {
      tenantSlug: tenantA.slug,
      serviceId: tenantA.serviceId,
      customerName: "Outside hours",
      contactDetail: "outside-hours@example.test",
      preferredTime: `${appointmentDate}T19:00`,
      idempotencyKey: randomUUID(),
    };
    const outsideWeeklyHours = await requestAppointment(repository, {
      ...retryableRequest,
      requestId: randomUUID(),
    });
    assert.deepEqual(outsideWeeklyHours, {
      ok: false,
      reason: "slot_unavailable",
    });

    await administrator.begin(async (transaction) => {
      await transaction`select set_config('app.tenant_id', ${tenantA.id}, true)`;
      await transaction`
        insert into availability_exceptions (
          tenant_id,
          location_id,
          staff_id,
          kind,
          starts_at,
          ends_at
        ) values (
          ${tenantA.id},
          ${tenantA.locationId},
          ${tenantA.staffId},
          'available',
          (${`${appointmentDate}T18:30`}::text::timestamp at time zone 'Africa/Lagos'),
          (${`${appointmentDate}T20:30`}::text::timestamp at time zone 'Africa/Lagos')
        )
      `;
    });
    const availableException = await requestAppointment(repository, {
      ...retryableRequest,
      requestId: randomUUID(),
    });
    assert.equal(availableException.ok, true);

    // The database constraint must also protect writes that bypass the repository.
    // These appointments do not overlap without buffers; both guarded statuses
    // must reject the buffer overlap even with a non-UTC database session.
    assert.ok(availableException.ok);
    for (const status of ["pending", "confirmed"] as const) {
      await assert.rejects(
        administrator.begin(async (transaction) => {
          await transaction`select set_config('app.tenant_id', ${tenantA.id}, true)`;
          await transaction`set local time zone 'America/New_York'`;
          await transaction`
            update appointments set
              status = ${status},
              starts_at = ${`${appointmentDate}T10:35:00Z`}::timestamptz,
              ends_at = ${`${appointmentDate}T11:35:00Z`}::timestamptz
            where tenant_id = ${tenantA.id}
              and id = ${availableException.appointment.id}
          `;
        }),
        { code: "23P01" },
      );
    }
  },
);

bookingTest(
  "writes one appointment, event, audit, and outbox row per accepted booking",
  async ({
    administrator,
    repository,
    tenantA,
  }) => {
    for (let day = 30; day < 36; day += 1) {
      const command = {
        tenantSlug: tenantA.slug,
        serviceId: tenantA.serviceId,
        customerName: "Atomic booking",
        contactDetail: "atomic@example.test",
        preferredTime: `${futureLocalDate(day)}T10:30`,
        idempotencyKey: randomUUID(),
        requestId: randomUUID(),
      };
      const created = await requestAppointment(repository, command);
      assert.equal(created.ok && created.outcome, "created");
      const replay = await requestAppointment(repository, command);
      assert.equal(replay.ok && replay.outcome, "duplicate");
    }

    const aggregateCounts = await administrator.begin(async (transaction) => {
      await transaction`select set_config('app.tenant_id', ${tenantA.id}, true)`;
      return transaction<
        {
          appointments: number;
          events: number;
          audits: number;
          outbox: number;
        }[]
      >`
          select
            (select count(*)::int from appointments where tenant_id = ${tenantA.id}) as appointments,
            (select count(*)::int from appointment_events where tenant_id = ${tenantA.id}) as events,
            (select count(*)::int from audit_logs where tenant_id = ${tenantA.id}) as audits,
            (select count(*)::int from outbox_events where tenant_id = ${tenantA.id}) as outbox
        `;
    });
    assert.deepEqual(aggregateCounts[0], {
      appointments: 6,
      events: 6,
      audits: 6,
      outbox: 6,
    });
  },
);

bookingTest(
  "reuses phone customers across distinct bookings without crossing tenants",
  async ({
    administrator,
    repository,
    tenantA,
    tenantB,
    appointmentDate,
  }) => {
    const phone = "+2348000000000";
    const book = (tenant: typeof tenantA | typeof tenantB, time: string) =>
      requestAppointment(repository, {
        tenantSlug: tenant.slug,
        serviceId: tenant.serviceId,
        customerName: "Phone customer",
        contactDetail: phone,
        preferredTime: `${appointmentDate}T${time}`,
        idempotencyKey: randomUUID(),
        requestId: randomUUID(),
      });

    const results = await Promise.all([
      book(tenantA, "09:00"),
      book(tenantA, "11:00"),
      book(tenantB, "09:00"),
    ]);
    assert.deepEqual(
      results.map((result) => result.ok && result.outcome),
      ["created", "created", "created"],
    );

    const customerIds = async (tenantId: string) =>
      administrator.begin(async (transaction) => {
        await transaction`select set_config('app.tenant_id', ${tenantId}, true)`;
        const customers = await transaction<{ id: string }[]>`
          select id from customers
          where tenant_id = ${tenantId} and phone = ${phone}
        `;
        const appointments = await transaction<{ customerId: string }[]>`
          select customer_id as "customerId" from appointments
          where tenant_id = ${tenantId}
        `;
        assert.equal(customers.length, 1);
        assert.ok(customers[0]);
        assert.ok(
          appointments.every((appointment) => appointment.customerId === customers[0]?.id),
        );
        return { id: customers[0].id, count: appointments.length };
      });
    const a = await customerIds(tenantA.id);
    const b = await customerIds(tenantB.id);
    assert.equal(a.count, 2);
    assert.equal(b.count, 1);
    assert.notEqual(a.id, b.id);
  },
);
