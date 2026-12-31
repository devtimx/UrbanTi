import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp, type AppDependencies } from '../src/app';

export interface TestServer {
  baseUrl: string;
  close: () => Promise<void>;
}

const running: TestServer[] = [];

export async function startTestServer(deps: AppDependencies = {}): Promise<TestServer> {
  const app = createApp(deps);
  const server = await new Promise<Server>((resolve, reject) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    instance.on('error', reject);
  });
  const { port } = server.address() as AddressInfo;
  const harness: TestServer = {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
  running.push(harness);
  return harness;
}

export async function closeTestServers(): Promise<void> {
  await Promise.all(running.splice(0).map((server) => server.close()));
}
