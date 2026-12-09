import { IRestApiSystem } from "./IRestApiSystem";

/**
 * Level Up: Advanced 5th Edition. Implements only the generic path (the default
 * `system.attributes.hp`). Advanced filters, the creature index and named resources
 * are left out on purpose. Those endpoints report a5e as unsupported, and do not
 * guess at its data model.
 */
export class a5e implements IRestApiSystem {}
