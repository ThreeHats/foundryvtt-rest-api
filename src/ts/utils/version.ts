export function getFoundryVersion(): string {
    return game.version;
}

export function getFoundryVersionMajor(): number {
    return parseInt(getFoundryVersion().split('.')[0], 10);
}

export function getSystemVersion(): string {
    return (game.system as any).version;
}
