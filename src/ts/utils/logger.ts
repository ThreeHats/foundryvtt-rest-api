import { moduleId } from "../constants";

export class ModuleLogger {
  static debugLevel(): number {
    return (game as Game).settings.get(moduleId, "logLevel") as number;
  }

  // The stored levels keep the 3.4.1 meaning: 0 and 1 print each line, 2 prints
  // info and up, 3 prints warn and up.
  static debug(message: string, ...args: any[]): string {
    if (this.debugLevel() <= 1) {
      console.log(`${moduleId} | ${message}`, ...args);
    }
    return message;
  }

  static info(message: string, ...args: any[]): string {
    if (this.debugLevel() <= 2) {
        console.log(`${moduleId} | ${message}`, ...args);
    }
    return message;
  }

  static warn(message: string, ...args: any[]): string {
    if (this.debugLevel() <= 3) {
      console.warn(`${moduleId} | ${message}`, ...args);
    }
    return message;
  }

  static error(message: string, ...args: any[]): string {
    console.error(`${moduleId} | ${message}`, ...args);
    return message;
  }
}