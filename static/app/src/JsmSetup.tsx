import { useRef, useState } from 'react';
import { invoke } from '@forge/bridge';
import { object, integer, text } from '../../../src/domain/inventory/model';
import { inventoryResponse, invocationFailure } from './invocation-error';

const targetKeys = ['projectId', 'serviceDeskId', 'requestTypeId'] as const;
const fields = ['marker', 'policy', 'warning', 'deadline'] as const;
const severityCodes = ['1', '2', '3', '4', '5'] as const;
function identifier(value: unknown): string {
  const id = text(value, 20);
  if (!/^[1-9][0-9]{0,19}$/.test(id)) throw new Error('INVALID_RESPONSE');
  return id;
}
function targetSummary(input: unknown) {
  const value = object(input);
  return {
    version: integer(value.version),
    projectId: identifier(value.projectId),
    serviceDeskId: identifier(value.serviceDeskId),
    requestTypeId: identifier(value.requestTypeId),
  };
}

export function JsmSetup({
  tenantId,
  incidentId,
}: {
  tenantId: string;
  incidentId: string | undefined;
}) {
  const [target, setTarget] = useState<ReturnType<
    typeof targetSummary
  > | null>();
  const [reconciliation, setReconciliation] = useState<{
    incidentId: string;
    target: ReturnType<typeof targetSummary>;
  }>();
  const [message, setMessage] = useState(
    'Load the current JSM setup before saving or sending.',
  );
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);

  async function request(action: string, body: Record<string, unknown> = {}) {
    return inventoryResponse(
      await invoke('incidents', { action, tenantId, ...body }),
    );
  }

  async function run(work: () => Promise<string>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    try {
      setMessage(await work());
    } catch (error) {
      setTarget(undefined);
      setReconciliation(undefined);
      setMessage(invocationFailure(error));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  return (
    <details>
      <summary>Jira Service Management setup</summary>
      <p role="status">{message}</p>
      <button
        disabled={busy}
        onClick={() =>
          void run(async () => {
            const response = await request('loadJsmSetup');
            if (response === null) {
              setTarget(null);
              return 'No JSM configuration saved.';
            }
            setTarget(targetSummary(response));
            return 'Verified stored target loaded.';
          })
        }
      >
        Load JSM setup
      </button>
      {target !== undefined && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            void run(async () => {
              const response = object(
                await request('saveJsmSetup', {
                  expected: target?.version ?? 0,
                  configuration: {
                    ...Object.fromEntries(
                      targetKeys.map((key) => [key, data.get(key)]),
                    ),
                    fields: Object.fromEntries(
                      fields.map((key) => [key, data.get(key)]),
                    ),
                    priorityIds: Object.fromEntries(
                      severityCodes.map((code) => [code, data.get(code)]),
                    ),
                  },
                }),
              );
              if (response.saved !== true) throw new Error('INVALID_RESPONSE');
              setTarget(undefined);
              return 'JSM setup saved. Reload before admitting a request.';
            });
          }}
        >
          <fieldset disabled={busy} key={target?.version ?? 0}>
            <legend>
              {target
                ? `Replace setup version ${target.version}`
                : 'Configure the approved service desk'}
            </legend>
            {target && (
              <p>
                Finish any prepared JSM create admission before replacing its
                target.
              </p>
            )}
            {targetKeys.map((key, index) => (
              <label key={key}>
                {
                  ['Jira project ID', 'Service desk ID', 'Request type ID'][
                    index
                  ]
                }{' '}
                <input
                  name={key}
                  required
                  maxLength={20}
                  inputMode="numeric"
                  defaultValue={target?.[key]}
                />
              </label>
            ))}
            {fields.map((field) => (
              <label key={field}>
                Custom field for {field}{' '}
                <input
                  name={field}
                  required
                  maxLength={32}
                  placeholder="customfield_…"
                />
              </label>
            ))}
            {severityCodes.map((code) => (
              <label key={code}>
                Jira priority ID for Zabbix severity {code}{' '}
                <input
                  name={code}
                  required
                  maxLength={20}
                  inputMode="numeric"
                />
              </label>
            ))}
            <button>Verify and save JSM setup</button>
          </fieldset>
        </form>
      )}
      {target && incidentId && (
        <>
          <p>
            Selected incident: {incidentId}. Target: project {target.projectId},
            service desk {target.serviceDeskId}, request type{' '}
            {target.requestTypeId}. An approved request may send Jira's native
            notifications.
          </p>
          <button
            disabled={busy}
            onClick={() =>
              void run(async () => {
                const response = object(
                  await request('queueJsmCreate', {
                    incidentId,
                    expected: target.version,
                  }),
                );
                if (typeof response.queued !== 'boolean')
                  throw new Error('INVALID_RESPONSE');
                setTarget(undefined);
                return response.queued
                  ? 'Exact incident admitted to the worker. Reload incidents to verify the Jira link. If delivery is uncertain, review the saved request separately.'
                  : 'This incident is already linked. Reload incidents.';
              })
            }
          >
            Admit selected incident for JSM creation
          </button>
        </>
      )}
      {incidentId && (
        <button
          disabled={busy}
          onClick={() =>
            void run(async () => {
              const value = await request('loadJsmReconciliation', {
                incidentId,
              });
              setReconciliation(
                value === null
                  ? undefined
                  : { incidentId, target: targetSummary(value) },
              );
              return value === null
                ? 'No uncertain JSM request is available for this incident.'
                : 'Original target loaded. Reconciliation searches for the saved request and does not create a new one.';
            })
          }
        >
          Review saved JSM request for reconciliation
        </button>
      )}
      {reconciliation && reconciliation.incidentId === incidentId && (
        <>
          <p>
            Original project {reconciliation.target.projectId}, service desk{' '}
            {reconciliation.target.serviceDeskId}, request type{' '}
            {reconciliation.target.requestTypeId}.
          </p>
          <button
            disabled={busy}
            onClick={() =>
              void run(async () => {
                const response = object(
                  await request('queueJsmReconciliation', {
                    incidentId,
                    expected: reconciliation.target.version,
                  }),
                );
                if (response.queued !== true)
                  throw new Error('INVALID_RESPONSE');
                setReconciliation(undefined);
                return 'One reconciliation queued for the saved request. Reload incidents to verify the link.';
              })
            }
          >
            Admit one JSM reconciliation
          </button>
        </>
      )}
    </details>
  );
}
