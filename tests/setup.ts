// Foundry provides Hooks before loading modules; tests run in Node instead.
(global as any).Hooks = {
  once: jest.fn(),
  on: jest.fn(),
  off: jest.fn(),
};
