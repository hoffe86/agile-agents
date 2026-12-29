export function createApiClient(token, fetchApi = globalThis.fetch) {
    return async function request(route, data) {
        const response = await fetchApi(`/api/${route}`, {
            method: data ? "POST" : "GET",
            headers: { Authorization: `Bearer ${token}`, ...(data ? { "Content-Type": "application/json" } : {}) },
            body: data ? JSON.stringify(data) : undefined,
            signal: AbortSignal.timeout(route === "save" ? 45000 : 15000),
        });
        const result = await response.json();
        if (!response.ok) throw Object.assign(new Error(result.message || "Request failed."), { state: result.state });
        return result;
    };
}
