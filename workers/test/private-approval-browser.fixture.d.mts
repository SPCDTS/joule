export function approveInConsole(scope:string,send:(path:string,init:RequestInit)=>Promise<Response>,remoteFetch?:typeof fetch):Promise<void>;
