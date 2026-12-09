import { ModuleLogger } from "./logger";

interface FoundryCollection<T> {
    size: number;
    contents: T[];
    entries(): IterableIterator<[string, T]>;
}

/**
 * `value` when JSON can hold it, else null and the reason. The socket drops a
 * message that JSON cannot hold, and the caller then gets no reply.
 */
export function jsonSafeResult(value: any): { result: any; warning?: string } {
    try {
        JSON.stringify(value);
        return { result: value };
    } catch (error) {
        return {
            result: null,
            warning: `The result cannot go into JSON: ${(error as Error)?.message ?? String(error)}`
        };
    }
}

export function deepSerializeEntity(entity: any): any {
    if (!entity) return null;
    
    try {
        let serialized = entity.toObject ? entity.toObject(true) : JSON.parse(JSON.stringify(entity));

        // Some system getters serialize as null. Copy them back from the live
        // document for the paths that matter.
        if (entity.system) {
            if (entity.system.attributes) {
                for (const [attrKey, attrValue] of Object.entries(entity.system.attributes)) {
                    if (
                        serialized.system?.attributes?.[attrKey] === null && 
                        attrValue !== null
                    ) {
                        if (!serialized.system.attributes) serialized.system.attributes = {};
                        serialized.system.attributes[attrKey] = JSON.parse(JSON.stringify(attrValue));
                    }
                    
                    if (typeof attrValue === 'object' && attrValue !== null) {
                        for (const [subKey, subValue] of Object.entries(attrValue)) {
                            if (
                                serialized.system?.attributes?.[attrKey]?.[subKey] === null && 
                                subValue !== null
                            ) {
                                if (!serialized.system.attributes[attrKey]) serialized.system.attributes[attrKey] = {};
                                serialized.system.attributes[attrKey][subKey] = JSON.parse(JSON.stringify(subValue));
                            }
                        }
                    }
                }
            }
            
            ['traits', 'abilities', 'skills', 'resources'].forEach(propKey => {
                if (entity.system[propKey]) {
                    for (const [key, value] of Object.entries(entity.system[propKey])) {
                        if (
                            serialized.system?.[propKey]?.[key] === null && 
                            value !== null
                        ) {
                            if (!serialized.system[propKey]) serialized.system[propKey] = {};
                            serialized.system[propKey][key] = JSON.parse(JSON.stringify(value));
                        }
                        
                        if (typeof value === 'object' && value !== null) {
                            for (const [subKey, subValue] of Object.entries(value)) {
                                if (
                                    serialized.system?.[propKey]?.[key]?.[subKey] === null && 
                                    subValue !== null
                                ) {
                                    if (!serialized.system[propKey][key]) serialized.system[propKey][key] = {};
                                    serialized.system[propKey][key][subKey] = JSON.parse(JSON.stringify(subValue));
                                }
                            }
                        }
                    }
                }
            });
        }

        // Embedded documents lose the same getters, so redo them one by one.
        if (entity.items && entity.items.size > 0 && Array.isArray(serialized.items)) {
            try {
                const itemCollection = entity.items as FoundryCollection<any>;
                
                // contents[] is the safer read. entries() is the fallback.
                if (Array.isArray(itemCollection.contents)) {
                    for (let i = 0; i < itemCollection.contents.length; i++) {
                        if (i < serialized.items.length) {
                            serialized.items[i] = deepSerializeEntity(itemCollection.contents[i]);
                        }
                    }
                } 
                else if (typeof itemCollection.entries === 'function') {
                    const itemEntries = Array.from(itemCollection.entries());
                    for (let i = 0; i < itemEntries.length; i++) {
                        const item = itemEntries[i][1];
                        if (i < serialized.items.length) {
                            serialized.items[i] = deepSerializeEntity(item);
                        }
                    }
                }
            } catch (err) {
                ModuleLogger.warn('Failed to process entity.items collection:', err);
            }
        }
        
        if (entity.effects && entity.effects.size > 0 && Array.isArray(serialized.effects)) {
            try {
                const effectCollection = entity.effects as FoundryCollection<any>;
                
                if (Array.isArray(effectCollection.contents)) {
                    for (let i = 0; i < effectCollection.contents.length; i++) {
                        if (i < serialized.effects.length) {
                            serialized.effects[i] = deepSerializeEntity(effectCollection.contents[i]);
                        }
                    }
                }
                else if (typeof effectCollection.entries === 'function') {
                    const effectEntries = Array.from(effectCollection.entries());
                    for (let i = 0; i < effectEntries.length; i++) {
                        const effect = effectEntries[i][1];
                        if (i < serialized.effects.length) {
                            serialized.effects[i] = deepSerializeEntity(effect);
                        }
                    }
                }
            } catch (err) {
                ModuleLogger.warn('Failed to process entity.effects collection:', err);
            }
        }
        
        return serialized;
    } catch (error) {
        ModuleLogger.error(`Error deep serializing entity:`, error);
        return entity.toObject ? entity.toObject() : entity;
    }
}