import Fastify from 'fastify';
import { Agent, get } from 'http';
import type { AddressInfo } from 'net';
import { describe, expect, it } from 'vitest';
import { closeWithin } from './http-close.js';

describe('closeWithin', () => {
  it('waits for a handler on either address of localhost, and for no idle connection after it', async () => {
    const fastify = Fastify();
    const close = closeWithin(fastify, 5000);
    let finished = 0;
    fastify.get('/slow', async () => {
      await new Promise((r) => setTimeout(r, 300));
      finished++;
      return 'ok';
    });
    await fastify.listen({ port: 0, host: 'localhost' });
    const { port } = fastify.server.address() as AddressInfo;
    const agent = new Agent({ keepAlive: true });
    const hosts = fastify.addresses().map((a) => a.address);
    const answers = hosts.map((host) => new Promise<number>((resolve, reject) => {
      get({ host, port, path: '/slow', agent }, (res) => { res.resume(); resolve(res.statusCode!); }).on('error', reject);
    }));
    await new Promise((r) => setTimeout(r, 100));
    const began = Date.now();
    await close();
    expect(finished).toBe(hosts.length);
    expect(Date.now() - began).toBeLessThan(2000);
    expect(await Promise.all(answers)).toEqual(hosts.map(() => 200));
    agent.destroy();
  });
});
