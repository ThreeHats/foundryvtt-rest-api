import { disableEventChannel, enableEventChannel } from "../src/ts/network/eventChannels";

jest.mock("../src/ts/utils/logger", () => ({
  ModuleLogger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

describe("scene event channel", () => {
  const callbacks = new Map<string, (...args: any[]) => void>();
  const socketManager = { isConnected: jest.fn(() => true), send: jest.fn() };
  let hookId = 0;

  beforeEach(() => {
    callbacks.clear();
    socketManager.send.mockClear();
    socketManager.isConnected.mockReturnValue(true);
    hookId = 0;
    (global as any).Hooks = {
      on: jest.fn((name: string, callback: (...args: any[]) => void) => {
        callbacks.set(name, callback);
        return ++hookId;
      }),
      off: jest.fn(),
    };
    (global as any).game = {
      modules: { get: jest.fn(() => ({ socketManager })) },
      settings: { get: jest.fn(() => 0) },
    };
  });

  afterEach(() => {
    disableEventChannel("scene-events");
  });

  test("emits scene activation from Foundry's updateScene hook", () => {
    enableEventChannel("scene-events");

    expect(callbacks.has("activateScene")).toBe(false);
    const onUpdateScene = callbacks.get("updateScene");
    expect(onUpdateScene).toBeDefined();

    const scene = { id: "scene-dev", name: "DEV Acceptance" };
    onUpdateScene?.(scene, { active: true });

    expect(socketManager.send).toHaveBeenCalledWith({
      type: "scene-event",
      data: { sceneId: "scene-dev", eventType: "scene-activate", name: "DEV Acceptance" },
    });
  });

  test("ignores unrelated scene updates and deactivation", () => {
    enableEventChannel("scene-events");
    const onUpdateScene = callbacks.get("updateScene");
    expect(onUpdateScene).toBeDefined();

    const scene = { id: "scene-dev", name: "DEV Acceptance" };
    onUpdateScene?.(scene, { name: "Renamed" });
    onUpdateScene?.(scene, { active: false });

    expect(socketManager.send).not.toHaveBeenCalled();
  });
});
