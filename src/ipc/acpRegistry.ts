import { invoke } from "@tauri-apps/api/core";
import { parseAcpCatalog } from "../agents/acpCatalog";

export async function fetchAcpCatalog() {
  return parseAcpCatalog(await invoke<unknown>("fetch_acp_registry"));
}
