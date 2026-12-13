import { CLIENT_ID_HEADER } from '@karotto/core';
import type {
  Method,
  Transport,
  TransportResponse,
} from '@/api/transport';

/** The slice of home-assistant-js-websocket's Connection the card uses. */
export type HassConnection = {
  sendMessagePromise: <T>(message: Record<string, unknown>) => Promise<T>;
  subscribeMessage: <T>(
    callback: (message: T) => void,
    subscribe: Record<string, unknown>,
    options?: { resubscribe?: boolean },
  ) => Promise<() => Promise<void>>;
  addEventListener: (
    event: 'ready',
    listener: () => void,
  ) => void;
  removeEventListener: (
    event: 'ready',
    listener: () => void,
  ) => void;
};

export type HaTransport = Transport & { stop: () => void };

type StreamMessage
  = | {
    kind: 'event';
    type: string;
    event: unknown;
  }
  | { kind: 'resync' }
  | { kind: 'closed' };

type HassError = {
  code?: string | number;
  message?: string;
};

const RETRY_MIN_MS = 1000;
const RETRY_MAX_MS = 30_000;
const ERR_CONNECTION_LOST = 3;
const NOT_LOADED_YET = new Set<unknown>([
  'unknown_command',
  'not_found',
  'not_ready',
]);
const UNREACHABLE = new Set<unknown>([
  'home_assistant_error',
  ERR_CONNECTION_LOST,
]);

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null ? (error as HassError).code : error;
}

/** Requests Home Assistant turned away before Karotto saw them are safe to repeat; anything else only if it reads. */
function retryable(
  error: unknown,
  method: Method,
): boolean {
  const code = errorCode(error);
  return NOT_LOADED_YET.has(code) || (method === 'GET' && UNREACHABLE.has(code));
}

function failure(error: unknown): TransportResponse {
  const {
    code = 'home_assistant',
    message = 'Home Assistant rejected the request',
  } = (typeof error === 'object' && error !== null ? error : {}) as HassError;
  return {
    status: code === 'unauthorized' ? 403 : 502,
    statusText: message,
    body: {
      error: {
        code: String(code),
        message,
      },
    },
  };
}

const sleep = (ms: number) => new Promise<void>((resolve) => {
  setTimeout(
    resolve,
    ms,
  );
});

const backOff = (ms: number) => Math.min(
  ms * 2,
  RETRY_MAX_MS,
);

export function haTransport(
  connection: () => Promise<HassConnection>,
  configEntryId: string | undefined,
  onWaiting: (waiting: boolean) => void,
): HaTransport {
  const entry = configEntryId === undefined ? {} : { config_entry_id: configEntryId };
  let stopped = false;
  let retrying = 0;

  const setRetrying = (delta: number) => {
    retrying += delta;
    onWaiting(retrying > 0);
  };

  const request = async (
    message: Record<string, unknown>,
    method: Method,
  ): Promise<TransportResponse> => {
    let delay = RETRY_MIN_MS;
    let waiting = false;
    try {
      for (;;) {
        try {
          return await (await connection()).sendMessagePromise<TransportResponse>(message);
        } catch (error) {
          if (stopped || !retryable(
            error,
            method,
          )) {
            return failure(error);
          }
        }
        if (!waiting) {
          waiting = true;
          setRetrying(1);
        }
        await sleep(delay);
        delay = backOff(delay);
      }
    } finally {
      if (waiting) {
        setRetrying(-1);
      }
    }
  };

  return {
    stop: () => {
      stopped = true;
    },
    send: async (
      method,
      path,
      body,
      headers,
    ) => {
      const clientId = headers[CLIENT_ID_HEADER];
      return request(
        {
          type: 'karotto/request',
          method,
          path,
          ...(body === undefined ? {} : { body }),
          ...(clientId === undefined ? {} : { client_id: clientId }),
          ...entry,
        },
        method,
      );
    },
    listen: (listeners) => {
      let closed = false;
      let generation = 0;
      let unsubscribe: (() => Promise<void>) | undefined;

      const release = () => {
        const cancel = unsubscribe;
        unsubscribe = undefined;
        void cancel?.().catch(() => undefined);
      };

      const onMessage = (message: StreamMessage) => {
        if (message.kind === 'closed') {
          resubscribe();
        } else if (message.kind === 'resync') {
          listeners.onReconnect();
        } else if (listeners.types.includes(message.type)) {
          listeners.onEvent(
            message.type,
            message.event,
          );
        }
      };

      const subscribe = async (
        run: number,
        delay: number,
        reload: boolean,
      ): Promise<void> => {
        const current = () => !closed && !stopped && run === generation;
        try {
          const cancel = await (await connection()).subscribeMessage<StreamMessage>(
            onMessage,
            {
              type: 'karotto/events',
              ...entry,
            },
            { resubscribe: false },
          );
          if (!current()) {
            void cancel().catch(() => undefined);
            return;
          }
          unsubscribe = cancel;
          if (reload) {
            listeners.onReconnect();
          }
        } catch {
          await sleep(delay);
          if (current()) {
            await subscribe(
              run,
              backOff(delay),
              true,
            );
          }
        }
      };

      /** Home Assistant drops subscriptions when it restarts or Karotto reloads, and does not report failed resubscribes. */
      function resubscribe() {
        release();
        generation += 1;
        void subscribe(
          generation,
          RETRY_MIN_MS,
          true,
        );
      }

      void subscribe(
        generation,
        RETRY_MIN_MS,
        false,
      );
      void connection().then((conn) => {
        if (!closed) {
          conn.addEventListener(
            'ready',
            resubscribe,
          );
        }
      });

      return () => {
        closed = true;
        release();
        void connection().then((conn) => conn.removeEventListener(
          'ready',
          resubscribe,
        ));
      };
    },
  };
}
