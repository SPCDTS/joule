export * from "../../src/sandbox/layerfs-gateway";

export const layerfsConfigured = (): boolean => true;

export const layerfsStoreFetch = async (): Promise<Response> => Response.json({ ok: true });
