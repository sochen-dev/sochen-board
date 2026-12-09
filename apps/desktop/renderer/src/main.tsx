import "./fonts.css";
import "./styles.css";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { ChunkGuard, installChunkRecovery } from "./ChunkGuard";

installChunkRecovery();
createRoot(document.getElementById("root")!).render(<ChunkGuard outer><App /></ChunkGuard>);
