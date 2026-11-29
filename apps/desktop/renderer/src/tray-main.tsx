import "./fonts.css";
import "./styles.css";
import { createRoot } from "react-dom/client";
import { TrayApp } from "./TrayApp";

createRoot(document.getElementById("root")!).render(<TrayApp />);
