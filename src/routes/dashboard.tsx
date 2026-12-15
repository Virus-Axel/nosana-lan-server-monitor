import { createFileRoute, Link } from "@tanstack/react-router";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useEffect, useRef, useState } from "react";

// -----------------------------------------------------------------------------
// Types
// -----------------------------------------------------------------------------

type ProfileHost = {
    ip: string;
    hostname: string;
    networkCidr: string;
    selected: boolean;
    username?: string | null;
    hostKeyFingerprint?: string | null;
};

type CustomCommand = {
    id: string;
    name: string;
    command: string;
    builtIn?: boolean;
};

const DEFAULT_COMMANDS: CustomCommand[] = [
  {
      id: "builtin-reboot",
      name: "Reboot",
      command: "sudo reboot",
      builtIn: true,
  },
  {
      id: "builtin-nvidia-smi",
      name: "nvidia-smi",
      command: "nvidia-smi",
      builtIn: true,
  },
];

type CommandOutputEvent = {
    session_id: string;
    output: string;
};

type CommandFinishedEvent = {
    session_id: string;
    exit_code: number;
};

type CommandErrorEvent = {
    session_id: string;
    error: string;
};

type Profile = {
    customCommands: CustomCommand[];
    networks: {
        id: string;
        interface: string;
        ip: string;
        cidr: string;
        enabled: boolean;
    }[];
    hosts: ProfileHost[];
};

type SetupStage = "credentials" | "fingerprint";

type VcsaCell = {
    character: string;
    foreground: number;
    background: number;
    blink: boolean;
};

type VcsaScreen = {
    rows: number;
    columns: number;
    cursorX: number;
    cursorY: number;
    cells: VcsaCell[];
};

type ServerOutput = {
    output: VcsaScreen | null;
    error: string | null;
    updatedAt: string | null;
    loading: boolean;
};

const POLL_INTERVAL = 5000;

// -----------------------------------------------------------------------------
// VGA colors
// -----------------------------------------------------------------------------

const VGA_COLORS = [
    "#000000",
    "#0000AA",
    "#00AA00",
    "#00AAAA",
    "#AA0000",
    "#AA00AA",
    "#AA5500",
    "#AAAAAA",
    "#555555",
    "#5555FF",
    "#55FF55",
    "#55FFFF",
    "#FF5555",
    "#FF55FF",
    "#FFFF55",
    "#FFFFFF",
];

// -----------------------------------------------------------------------------
// VCSA terminal renderer
// -----------------------------------------------------------------------------

function VcsaTerminal({ screen }: { screen: VcsaScreen }) {
    const containerRef = useRef<HTMLDivElement>(null);

    const [containerSize, setContainerSize] = useState({
        width: 0,
        height: 0,
    });

    const fontSize = 8;
    const lineHeight = fontSize * 1.2;

    // Approximate width of a monospace character at the selected font size.
    const characterWidth = fontSize * 0.602;

    // Number of characters that fit horizontally.
    const charactersPerLine =
        containerSize.width > 0
            ? Math.max(
                1,
                Math.floor(containerSize.width / characterWidth)
            )
            : screen.columns;

    // Number of lines that fit vertically.
    const visibleLines =
        containerSize.height > 0
            ? Math.max(
                1,
                Math.floor(containerSize.height / lineHeight)
            )
            : screen.rows;

    // -------------------------------------------------------------------------
    // Observe container dimensions
    // -------------------------------------------------------------------------

    useEffect(() => {
        const element = containerRef.current;

        if (!element) {
            return;
        }

        const updateSize = () => {
            setContainerSize({
                width: element.clientWidth,
                height: element.clientHeight,
            });
        };

        updateSize();

        const observer = new ResizeObserver(updateSize);
        observer.observe(element);

        return () => observer.disconnect();
    }, []);

    // -------------------------------------------------------------------------
    // Wrap terminal rows
    // -------------------------------------------------------------------------

    const wrappedLines: VcsaCell[][] = [];

    for (let row = 0; row < screen.rows; row++) {
      const rowCells = screen.cells.slice(
          row * screen.columns,
          (row + 1) * screen.columns
      );
      
      // Remove trailing blank cells before wrapping.
      while (
          rowCells.length > 0 &&
          rowCells[rowCells.length - 1].character === " "
      ) {
          rowCells.pop();
      }

        for (
            let i = 0;
            i < rowCells.length;
            i += charactersPerLine
        ) {
            wrappedLines.push(
                rowCells.slice(i, i + charactersPerLine)
            );
        }
    }

    // -------------------------------------------------------------------------
    // Keep the bottom of the terminal visible
    // -------------------------------------------------------------------------

    const visibleWrappedLines = wrappedLines.slice(-visibleLines);

    // -------------------------------------------------------------------------
    // Render
    // -------------------------------------------------------------------------

    return (
        <>
            <style>
                {`
                    @keyframes vcsa-blink {
                        50% {
                            visibility: hidden;
                        }
                    }
                `}
            </style>

            <div
                ref={containerRef}
                className="flex h-full w-full flex-col justify-end overflow-hidden"
                style={{
                    fontFamily: "monospace",
                    fontSize: `${fontSize}px`,
                    lineHeight: 1.2,
                    colorScheme: "only light",
                }}
            >
                <div className="flex shrink-0 flex-col">
                    {visibleWrappedLines.map((line, lineIndex) => (
                        <div
                            key={lineIndex}
                            className="flex"
                            style={{
                                whiteSpace: "pre",
                                height: `${lineHeight}px`,
                                flexShrink: 0,
                            }}
                        >
                            {line.map((cell, cellIndex) => (
                                <span
                                    key={cellIndex}
                                    style={{
                                        color:
                                            VGA_COLORS[cell.foreground] ??
                                            VGA_COLORS[7],

                                        backgroundColor:
                                            VGA_COLORS[cell.background] ??
                                            VGA_COLORS[0],

                                        animation: cell.blink
                                            ? "vcsa-blink 1s steps(1, end) infinite"
                                            : undefined,

                                        width: `${characterWidth}px`,
                                        height: `${lineHeight}px`,
                                        flexShrink: 0,
                                        display: "inline-flex",
                                        alignItems: "center",
                                        justifyContent: "center",
                                    }}
                                >
                                    {cell.character}
                                </span>
                            ))}
                        </div>
                    ))}
                </div>
            </div>
        </>
    );
}

// -----------------------------------------------------------------------------
// Terminal panel
// -----------------------------------------------------------------------------

function TerminalPanel({
    host,
    serverOutput,
    customCommands,
    onAddCommand,
    onEditCommand,
    onRunCommand,
}: {
    host: ProfileHost;
    serverOutput?: ServerOutput;
    customCommands: CustomCommand[];
    onAddCommand: () => void;
    onEditCommand: (command: CustomCommand) => void;
    onRunCommand: (command: CustomCommand) => void;
}) {
    const configured = Boolean(
        host.username && host.hostKeyFingerprint
    );

    const commandMenuRef = useRef<HTMLDetailsElement>(null);

    useEffect(() => {
        function closeMenuOnOutsideClick(event: PointerEvent) {
            const menu = commandMenuRef.current;
            if (menu?.open && !menu.contains(event.target as Node)) {
                menu.open = false;
            }
        }

        function closeMenuOnEscape(event: KeyboardEvent) {
            if (event.key === "Escape" && commandMenuRef.current?.open) {
                commandMenuRef.current.open = false;
            }
        }

        document.addEventListener("pointerdown", closeMenuOnOutsideClick);
        document.addEventListener("keydown", closeMenuOnEscape);

        return () => {
            document.removeEventListener("pointerdown", closeMenuOnOutsideClick);
            document.removeEventListener("keydown", closeMenuOnEscape);
        };
    }, []);

    const connected =
        configured &&
        !!serverOutput?.updatedAt &&
        !serverOutput.error &&
        !serverOutput.loading;

    let status = "Setup required";
    let statusColor = "bg-yellow-500";

    if (configured) {
        if (serverOutput?.loading && !serverOutput.updatedAt) {
            status = "Connecting";
            statusColor = "bg-yellow-500";
        } else if (serverOutput?.error) {
            status = "Connection error";
            statusColor = "bg-red-500";
        } else if (connected) {
            status = "Connected";
            statusColor = "bg-emerald-500";
        } else {
            status = "Waiting";
            statusColor = "bg-yellow-500";
        }
    }

    return (
        <section className="flex h-[280px] min-w-0 flex-col overflow-hidden rounded-xl border border-zinc-800 bg-[#09090b] shadow-xl">

            {/* Header */}

            <div className="flex shrink-0 items-center justify-between border-b border-zinc-800 bg-zinc-900 px-4 py-3">
                <div className="flex min-w-0 items-center gap-3">
                    <div className="min-w-0">
                        <div className="truncate text-sm font-medium text-zinc-200">
                            {host.hostname}
                        </div>

                        <div className="text-xs text-zinc-500">
                            {host.username ?? "Not configured"}@{host.ip}
                        </div>
                    </div>
                </div>

                <div className="flex shrink-0 items-center gap-3">
                    <span className={`h-2 w-2 rounded-full ${statusColor}`} />
                    <span className="text-xs text-zinc-400">{status}</span>

                    <details ref={commandMenuRef} className="group relative">
                        <summary
                            aria-label={`Commands for ${host.hostname}`}
                            className="flex h-8 w-8 cursor-pointer list-none items-center justify-center rounded-md text-lg text-zinc-400 transition hover:bg-zinc-800 hover:text-white [&::-webkit-details-marker]:hidden"
                        >
                            ⋮
                        </summary>
                        <div className="absolute right-0 top-full z-30 mt-1 max-h-72 w-56 overflow-y-auto rounded-lg border border-zinc-700 bg-zinc-900 p-1 shadow-2xl">
                            {customCommands.length > 0 ? customCommands.map((command) => (
                                <div key={command.id} className="flex items-center gap-1">
                                    <button
                                        type="button"
                                        disabled={!configured}
                                        onClick={(event) => {
                                            const details = event.currentTarget.closest("details");
                                            if (details) details.open = false;
                                            onRunCommand(command);
                                        }}
                                        className="min-w-0 flex-1 rounded-md px-3 py-2 text-left text-sm text-zinc-200 transition hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40"
                                    >
                                        {command.name}
                                    </button>
                                    {!command.builtIn && (
                                        <button
                                            type="button"
                                            aria-label={`Edit ${command.name}`}
                                            onClick={(event) => {
                                                const details = event.currentTarget.closest("details");
                                                if (details) details.open = false;
                                                onEditCommand(command);
                                            }}
                                            className="rounded-md px-2 py-2 text-xs text-zinc-500 hover:bg-zinc-800 hover:text-white"
                                        >Edit</button>
                                    )}
                                </div>
                            )) : (
                                <div className="px-3 py-2 text-xs text-zinc-500">No custom commands</div>
                            )}
                            <div className="my-1 border-t border-zinc-800" />
                            <button
                                type="button"
                                onClick={(event) => {
                                    const details = event.currentTarget.closest("details");
                                    if (details) details.open = false;
                                    onAddCommand();
                                }}
                                className="block w-full rounded-md px-3 py-2 text-left text-sm text-blue-400 transition hover:bg-zinc-800"
                            >
                                + Add custom command
                            </button>
                        </div>
                    </details>
                </div>
            </div>

            {/* Terminal output */}

            <div className="min-h-0 flex-1 overflow-hidden bg-[#080808] p-3">

                {!configured && (
                    <div className="font-mono text-sm text-zinc-500">
                        SSH setup required for {host.ip}
                    </div>
                )}

                {configured &&
                    serverOutput?.loading &&
                    !serverOutput.updatedAt && (
                        <div className="font-mono text-sm text-zinc-500">
                            Connecting to {host.ip}...
                        </div>
                    )}

                {configured && serverOutput?.error && (
                    <div className="whitespace-pre-wrap break-words font-mono text-sm text-red-400">
                        {serverOutput.error}
                    </div>
                )}

                {configured && serverOutput?.output && (
                    <div className="flex h-full w-full items-end overflow-hidden">
                        <VcsaTerminal screen={serverOutput.output} />
                    </div>
                )}

                {configured &&
                    !serverOutput?.output &&
                    !serverOutput?.error &&
                    !serverOutput?.loading && (
                        <div className="font-mono text-sm text-zinc-600">
                            Waiting for terminal output...
                        </div>
                    )}
            </div>

            {/* Footer */}

            <div className="flex shrink-0 items-center justify-between border-t border-zinc-800 bg-zinc-900 px-3 py-2 text-[11px] text-zinc-500">
                <span>{host.networkCidr}</span>

                <span>
                    {serverOutput?.updatedAt
                        ? `Updated ${new Date(serverOutput.updatedAt).toLocaleTimeString()}`
                        : "No data"}
                </span>
            </div>
        </section>
    );
}

// -----------------------------------------------------------------------------
// Dashboard
// -----------------------------------------------------------------------------

const Dashboard: React.FC = () => {
    const [hosts, setHosts] = useState<ProfileHost[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);

    const [serverOutputs, setServerOutputs] = useState<
        Record<string, ServerOutput>
    >({});
    const [customCommands, setCustomCommands] = useState<CustomCommand[]>([]);
    const [commandEditorOpen, setCommandEditorOpen] = useState(false);
    const [editingCommandId, setEditingCommandId] = useState<string | null>(null);
    const [commandName, setCommandName] = useState("");
    const [commandText, setCommandText] = useState("");
    const [commandError, setCommandError] = useState<string | null>(null);
    const [commandBusy, setCommandBusy] = useState(false);
    const [commandTarget, setCommandTarget] = useState<ProfileHost | null>(null);
    const [commandOutput, setCommandOutput] = useState("");
    const [commandExitCode, setCommandExitCode] = useState<number | null>(null);
    const [commandResultTitle, setCommandResultTitle] = useState("");
    const [commandInput, setCommandInput] = useState("");
    const [commandInputIsPassword, setCommandInputIsPassword] = useState(false);
    const [commandSessionId, setCommandSessionId] = useState<string | null>(null);
    const commandSessionIdRef = useRef<string | null>(null);
    const commandUnlistenRef = useRef<UnlistenFn[]>([]);
    const commandOutputRef = useRef<HTMLDivElement>(null);
    const commandInputRef = useRef<HTMLInputElement>(null);

    const [setupOpen, setSetupOpen] = useState(false);
    const [setupQueue, setSetupQueue] = useState<ProfileHost[]>([]);
    const [setupIndex, setSetupIndex] = useState(0);

    const [setupStage, setSetupStage] =
        useState<SetupStage>("credentials");

    const [sshUsername, setSshUsername] = useState("");
    const [sshPassword, setSshPassword] = useState("");

    const [fingerprint, setFingerprint] = useState("");
    const [fingerprintConfirmed, setFingerprintConfirmed] =
        useState(false);

    const [setupBusy, setSetupBusy] = useState(false);
    const [setupError, setSetupError] = useState<string | null>(null);

    const currentSetupHost = setupQueue[setupIndex] ?? null;

    const pendingHosts = hosts.filter(
        (host) => !host.username || !host.hostKeyFingerprint
    );

    // -------------------------------------------------------------------------
    // Load profile
    // -------------------------------------------------------------------------

    useEffect(() => {
        async function loadProfile() {
            try {
                const profile = await invoke<Profile | null>("load_profile");

                if (!profile) {
                    setHosts([]);
                    setCustomCommands([]);
                    return;
                }

                setCustomCommands(profile.customCommands ?? []);

                const selectedHosts = profile.hosts.filter(
                    (host) => host.selected
                );

                setHosts(selectedHosts);

                const needsSetup = selectedHosts.filter(
                    (host) => !host.username || !host.hostKeyFingerprint
                );

                if (needsSetup.length > 0) {
                    setSetupQueue(needsSetup);
                    setSetupIndex(0);
                    setSshUsername(needsSetup[0].username ?? "");
                    setSetupOpen(true);
                }
            } catch (err) {
                setError(String(err));
            } finally {
                setLoading(false);
            }
        }

        loadProfile();
    }, []);

    // -------------------------------------------------------------------------
    // Poll servers
    // -------------------------------------------------------------------------

    useEffect(() => {
        const configuredHosts = hosts.filter(
            (host) => host.username && host.hostKeyFingerprint
        );

        if (configuredHosts.length === 0) {
            return;
        }

        let active = true;
        let running = false;

        async function updateServers() {
            if (running || !active) {
                return;
            }

            running = true;

            try {
                await Promise.all(
                    configuredHosts.map(async (host) => {
                        if (!active) {
                            return;
                        }

                        setServerOutputs((previous) => ({
                            ...previous,
                            [host.ip]: {
                                ...previous[host.ip],
                                output: previous[host.ip]?.output ?? null,
                                error: null,
                                updatedAt:
                                    previous[host.ip]?.updatedAt ?? null,
                                loading: true,
                            },
                        }));

                        try {
                            const output = await invoke<VcsaScreen>("run_ls", {
                                ip: host.ip,
                            });

                            if (!active) {
                                return;
                            }

                            setServerOutputs((previous) => ({
                                ...previous,
                                [host.ip]: {
                                    output,
                                    error: null,
                                    updatedAt: new Date().toISOString(),
                                    loading: false,
                                },
                            }));
                        } catch (err) {
                            if (!active) {
                                return;
                            }

                            setServerOutputs((previous) => ({
                                ...previous,
                                [host.ip]: {
                                    output: null,
                                    error: String(err),
                                    updatedAt: null,
                                    loading: false,
                                },
                            }));
                        }
                    })
                );
            } finally {
                running = false;
            }
        }

        updateServers();

        const interval = setInterval(updateServers, POLL_INTERVAL);

        return () => {
            active = false;
            clearInterval(interval);
        };
    }, [hosts]);

    // -------------------------------------------------------------------------
    // Custom commands
    // -------------------------------------------------------------------------

    async function persistCustomCommands(commands: CustomCommand[]) {
        setCommandBusy(true);
        setCommandError(null);
        try {
            await invoke("save_custom_commands", { customCommands: commands });
            setCustomCommands(commands);
            setCommandEditorOpen(false);
            setEditingCommandId(null);
            setCommandName("");
            setCommandText("");
        } catch (err) {
            setCommandError(String(err));
        } finally {
            setCommandBusy(false);
        }
    }

    function openNewCommandEditor() {
        setEditingCommandId(null);
        setCommandName("");
        setCommandText("");
        setCommandError(null);
        setCommandEditorOpen(true);
    }

    function openEditCommandEditor(command: CustomCommand) {
        setEditingCommandId(command.id);
        setCommandName(command.name);
        setCommandText(command.command);
        setCommandError(null);
        setCommandEditorOpen(true);
    }

    async function saveCustomCommand() {
        const name = commandName.trim();
        const command = commandText.trim();
        if (!name || !command) {
            setCommandError("Enter both a name and a command.");
            return;
        }

        const updated = editingCommandId
            ? customCommands.map((item) => item.id === editingCommandId
                ? { ...item, name, command }
                : item)
            : [...customCommands, { id: crypto.randomUUID(), name, command }];

        await persistCustomCommands(updated);
    }

    async function deleteCustomCommand(id: string) {
        if (!window.confirm("Delete this custom command?")) return;
        await persistCustomCommands(customCommands.filter((item) => item.id !== id));
    }

    async function clearCommandListeners() {
        for (const unlisten of commandUnlistenRef.current) {
            unlisten();
        }
        commandUnlistenRef.current = [];
    }

    async function stopCustomCommand() {
        const sessionId = commandSessionIdRef.current;
        if (sessionId) {
            try {
                await invoke("stop_custom_command", { sessionId });
            } catch (err) {
                console.error("Could not stop custom command:", err);
            }
            setCommandOutput((previous) => previous + "\n[Stopped by user]\n");
            setCommandExitCode(-1);
        }

        commandSessionIdRef.current = null;
        setCommandSessionId(null);
        setCommandBusy(false);
    }

    async function closeCommandOutput() {
        await stopCustomCommand();
        await clearCommandListeners();
        setCommandTarget(null);
        setCommandOutput("");
        setCommandExitCode(null);
        setCommandInput("");
    }

    async function executeCustomCommand(host: ProfileHost, command: CustomCommand) {
        await clearCommandListeners();
        commandSessionIdRef.current = null;

        setCommandTarget(host);
        setCommandResultTitle(command.name);
        setCommandOutput(`$ ${command.command}\n`);
        setCommandExitCode(null);
        setCommandInput("");
        setCommandInputIsPassword(false);
        setCommandSessionId(null);
        setCommandBusy(true);

        try {
            // Register listeners before starting the command so no early output is lost.
            const outputUnlisten = await listen<CommandOutputEvent>(
                "custom-command-output",
                (event) => {
                    if (event.payload.session_id !== commandSessionIdRef.current) return;
                    setCommandOutput((previous) => previous + event.payload.output);
                }
            );

            const finishedUnlisten = await listen<CommandFinishedEvent>(
                "custom-command-finished",
                (event) => {
                    if (event.payload.session_id !== commandSessionIdRef.current) return;
                    setCommandExitCode(event.payload.exit_code);
                    setCommandBusy(false);
                    commandSessionIdRef.current = null;
                    setCommandSessionId(null);
                }
            );

            const errorUnlisten = await listen<CommandErrorEvent>(
                "custom-command-error",
                (event) => {
                    if (event.payload.session_id !== commandSessionIdRef.current) return;
                    setCommandOutput((previous) =>
                        previous + `\n[Error] ${event.payload.error}\n`
                    );
                    setCommandExitCode(-1);
                    setCommandBusy(false);
                    commandSessionIdRef.current = null;
                    setCommandSessionId(null);
                }
            );

            commandUnlistenRef.current = [
                outputUnlisten,
                finishedUnlisten,
                errorUnlisten,
            ];

            const sessionId = crypto.randomUUID();
            commandSessionIdRef.current = sessionId;
            setCommandSessionId(sessionId);

            await invoke("start_custom_command", {
                ip: host.ip,
                command: command.command,
                sessionId,
            });
            requestAnimationFrame(() => commandInputRef.current?.focus());
        } catch (err) {
            setCommandOutput((previous) => previous + `\n[Error] ${String(err)}\n`);
            setCommandExitCode(-1);
            setCommandBusy(false);
            commandSessionIdRef.current = null;
            setCommandSessionId(null);
        }
    }

    async function sendCommandInput(event: React.FormEvent<HTMLFormElement>) {
        event.preventDefault();

        const sessionId = commandSessionIdRef.current;
        if (!sessionId) return;

        const input = commandInput;
        setCommandInput("");

        try {
            await invoke("send_custom_command_input", {
                sessionId,
                input: `${input}\n`,
            });
        } catch (err) {
            setCommandOutput((previous) => previous + `\n[Input error] ${String(err)}\n`);
        }

        commandInputRef.current?.focus();
    }

    async function sendCommandControlInput(input: string) {
        const sessionId = commandSessionIdRef.current;
        if (!sessionId) return;

        try {
            await invoke("send_custom_command_input", { sessionId, input });
        } catch (err) {
            setCommandOutput((previous) => previous + `\n[Input error] ${String(err)}\n`);
        }
    }

    useEffect(() => {
        if (commandOutputRef.current) {
            commandOutputRef.current.scrollTop = commandOutputRef.current.scrollHeight;
        }

        // sudo disables terminal echo and commonly prints this prompt.
        setCommandInputIsPassword(/\[sudo\].*password|password for .*:/i.test(commandOutput));
    }, [commandOutput]);

    useEffect(() => {
        return () => {
            for (const unlisten of commandUnlistenRef.current) {
                unlisten();
            }
            const sessionId = commandSessionIdRef.current;
            if (sessionId) {
                void invoke("stop_custom_command", { sessionId }).catch(() => {});
            }
        };
    }, []);

    // -------------------------------------------------------------------------
    // SSH setup
    // -------------------------------------------------------------------------

    function beginSshSetup() {
        const needsSetup = hosts.filter(
            (host) => !host.username || !host.hostKeyFingerprint
        );

        if (needsSetup.length === 0) {
            return;
        }

        setSetupQueue(needsSetup);
        setSetupIndex(0);
        setSshUsername(needsSetup[0].username ?? "");
        setSshPassword("");
        setFingerprint("");
        setFingerprintConfirmed(false);
        setSetupStage("credentials");
        setSetupError(null);
        setSetupOpen(true);
    }

    function cancelSshSetup() {
        setSshPassword("");
        setFingerprint("");
        setFingerprintConfirmed(false);
        setSetupStage("credentials");
        setSetupError(null);
        setSetupOpen(false);
    }

    async function retrieveFingerprint() {
        if (!currentSetupHost) {
            return;
        }

        if (!sshUsername.trim()) {
            setSetupError("Enter an SSH username.");
            return;
        }

        if (!sshPassword) {
            setSetupError("Enter the SSH password.");
            return;
        }

        setSetupBusy(true);
        setSetupError(null);

        try {
            const result = await invoke<string>(
                "get_ssh_host_fingerprint",
                {
                    ip: currentSetupHost.ip,
                }
            );

            setFingerprint(result);
            setFingerprintConfirmed(false);
            setSetupStage("fingerprint");
        } catch (err) {
            setSetupError(String(err));
        } finally {
            setSetupBusy(false);
        }
    }

    async function authenticateAndSave() {
        if (!currentSetupHost) {
            return;
        }

        if (!fingerprintConfirmed) {
            setSetupError("Confirm the server fingerprint first.");
            return;
        }

        setSetupBusy(true);
        setSetupError(null);

        try {
            await invoke("authenticate_ssh", {
                ip: currentSetupHost.ip,
                username: sshUsername.trim(),
                password: sshPassword,
                expectedFingerprint: fingerprint,
            });

            setHosts((previous) =>
                previous.map((host) =>
                    host.ip === currentSetupHost.ip
                        ? {
                            ...host,
                            username: sshUsername.trim(),
                            hostKeyFingerprint: fingerprint,
                        }
                        : host
                )
            );

            setSshPassword("");
            setFingerprint("");
            setFingerprintConfirmed(false);
            setSetupStage("credentials");

            const nextIndex = setupIndex + 1;

            if (nextIndex >= setupQueue.length) {
                setSetupOpen(false);
            } else {
                setSetupIndex(nextIndex);
                setSshUsername(
                    setupQueue[nextIndex].username ?? ""
                );
            }
        } catch (err) {
            setSetupError(String(err));
        } finally {
            setSetupBusy(false);
        }
    }

    // -------------------------------------------------------------------------
    // Render
    // -------------------------------------------------------------------------

    return (
        <main className="min-h-screen bg-zinc-950 text-zinc-100">
            <div className="mx-auto max-w-[1800px] px-6 py-8">

                <header className="mb-8 flex items-center justify-between gap-4">
                    <div>
                        <h1 className="text-2xl font-semibold tracking-tight">
                            Server dashboard
                        </h1>

                        <p className="mt-1 text-sm text-zinc-500">
                            Live server monitoring · Updates every 5 seconds
                        </p>
                    </div>

                    <div className="flex items-center gap-3">
                        {!loading && pendingHosts.length > 0 && (
                            <button
                                onClick={beginSshSetup}
                                className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white transition hover:bg-blue-500"
                            >
                                Configure SSH ({pendingHosts.length})
                            </button>
                        )}

                        <Link
                            to="/network-config"
                            className="rounded-lg border border-zinc-800 px-4 py-2 text-sm text-zinc-300 transition hover:bg-zinc-900"
                        >
                            Network setup
                        </Link>
                    </div>
                </header>

                {error && (
                    <div className="mb-6 rounded-lg border border-red-900 bg-red-950/40 px-4 py-3 text-sm text-red-300">
                        {error}
                    </div>
                )}

                {loading && (
                    <div className="py-20 text-center text-sm text-zinc-500">
                        Loading configuration...
                    </div>
                )}

                {!loading && !error && hosts.length === 0 && (
                    <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 px-6 py-16 text-center">
                        <h2 className="text-lg font-medium">
                            No servers selected
                        </h2>

                        <p className="mt-2 text-sm text-zinc-500">
                            Select some hosts in the network setup first.
                        </p>

                        <Link
                            to="/network-config"
                            className="mt-5 inline-block rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white transition hover:bg-blue-500"
                        >
                            Open network setup
                        </Link>
                    </div>
                )}

                {!loading && hosts.length > 0 && (
                    <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
                        {hosts.map((host) => (
                            <TerminalPanel
                                key={`${host.networkCidr}-${host.ip}`}
                                host={host}
                                serverOutput={serverOutputs[host.ip]}
                                customCommands={[...DEFAULT_COMMANDS, ...customCommands]}
                                onAddCommand={openNewCommandEditor}
                                onEditCommand={openEditCommandEditor}
                                onRunCommand={(command) => executeCustomCommand(host, command)}
                            />
                        ))}
                    </div>
                )}

                {!loading && hosts.length > 0 && (
                    <footer className="mt-6 flex justify-between text-xs text-zinc-600">
                        <span>{hosts.length} servers</span>
                        <span>Polling interval: {POLL_INTERVAL / 1000}s</span>
                    </footer>
                )}
            </div>

            {/* Custom command editor */}
            {commandEditorOpen && (
                <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/80 p-4">
                    <div className="w-full max-w-lg rounded-xl border border-zinc-800 bg-zinc-900 p-6 shadow-2xl">
                        <h2 className="text-lg font-semibold text-white">
                            {editingCommandId ? "Edit custom command" : "Add custom command"}
                        </h2>
                        <p className="mt-1 text-sm text-zinc-500">Available from every server's command menu.</p>

                        <label className="mt-5 block text-sm text-zinc-300">Name</label>
                        <input
                            autoFocus
                            value={commandName}
                            onChange={(event) => setCommandName(event.target.value)}
                            placeholder="Check GPU status"
                            className="mt-1 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white outline-none focus:border-blue-500"
                        />

                        <label className="mt-4 block text-sm text-zinc-300">Command</label>
                        <textarea
                            value={commandText}
                            onChange={(event) => setCommandText(event.target.value)}
                            placeholder="nvidia-smi"
                            rows={4}
                            spellCheck={false}
                            className="mt-1 w-full resize-y rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 font-mono text-sm text-white outline-none focus:border-blue-500"
                        />

                        {commandError && (
                            <div className="mt-3 whitespace-pre-wrap break-words rounded-lg border border-red-900 bg-red-950/40 px-3 py-2 text-sm text-red-300">{commandError}</div>
                        )}

                        <div className="mt-5 flex items-center justify-between gap-2">
                            <div className="flex gap-2">
                                {editingCommandId && (
                                    <button
                                        type="button"
                                        onClick={() => deleteCustomCommand(editingCommandId)}
                                        disabled={commandBusy}
                                        className="rounded-lg border border-red-900 px-3 py-2 text-sm text-red-400 hover:bg-red-950/50 disabled:opacity-50"
                                    >Delete</button>
                                )}
                                <button
                                    type="button"
                                    onClick={() => {
                                        setCommandEditorOpen(false);
                                        setCommandError(null);
                                    }}
                                    disabled={commandBusy}
                                    className="rounded-lg border border-zinc-700 px-3 py-2 text-sm text-zinc-300 hover:bg-zinc-800"
                                >Cancel</button>
                            </div>
                            <button
                                type="button"
                                onClick={saveCustomCommand}
                                disabled={commandBusy}
                                className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-500 disabled:opacity-50"
                            >{commandBusy ? "Saving..." : "Save command"}</button>
                        </div>
                    </div>
                </div>
            )}

            {/* Interactive custom command terminal */}
            {commandTarget && (
                <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/80 p-4">
                    <div className="flex max-h-[85vh] w-full max-w-3xl flex-col overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900 shadow-2xl">
                        <div className="flex items-start justify-between border-b border-zinc-800 px-5 py-4">
                            <div>
                                <h2 className="font-semibold text-white">{commandResultTitle}</h2>
                                <p className="mt-1 text-xs text-zinc-500">
                                    {commandTarget.hostname} · {commandTarget.ip}
                                </p>
                            </div>
                            <button
                                type="button"
                                onClick={() => void closeCommandOutput()}
                                className="rounded-md px-2 py-1 text-zinc-400 hover:bg-zinc-800 hover:text-white"
                                aria-label="Close command terminal"
                            >
                                ✕
                            </button>
                        </div>

                        <div
                            ref={commandOutputRef}
                            className="min-h-48 flex-1 overflow-auto bg-[#080808] p-4 font-mono text-xs leading-relaxed"
                        >
                            <pre className="whitespace-pre-wrap break-words text-zinc-200">
                                {commandOutput || (commandBusy ? "Starting command..." : "")}
                            </pre>
                        </div>

                        <form
                            onSubmit={sendCommandInput}
                            className="flex items-center gap-2 border-t border-zinc-800 bg-zinc-950 px-4 py-3"
                        >
                            <span className="font-mono text-sm text-emerald-500">$</span>
                            <input
                                ref={commandInputRef}
                                type={commandInputIsPassword ? "password" : "text"}
                                value={commandInput}
                                onChange={(event) => setCommandInput(event.target.value)}
                                onKeyDown={(event) => {
                                    if (event.ctrlKey && event.key.toLowerCase() === "c") {
                                        event.preventDefault();
                                        void sendCommandControlInput("\u0003");
                                    } else if (event.ctrlKey && event.key.toLowerCase() === "d") {
                                        event.preventDefault();
                                        void sendCommandControlInput("\u0004");
                                    }
                                }}
                                disabled={!commandBusy || !commandSessionId}
                                placeholder={
                                    !commandBusy
                                        ? "Command has finished"
                                        : commandInputIsPassword
                                            ? "Enter sudo password and press Enter..."
                                            : "Enter input and press Enter..."
                                }
                                autoComplete="off"
                                className="min-w-0 flex-1 bg-transparent font-mono text-sm text-white outline-none placeholder:text-zinc-600 disabled:opacity-50"
                            />
                            <button
                                type="submit"
                                disabled={!commandBusy || !commandSessionId}
                                className="rounded-md bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-500 disabled:cursor-not-allowed disabled:opacity-40"
                            >
                                Send
                            </button>
                        </form>

                        <div className="flex items-center justify-between border-t border-zinc-800 px-5 py-3">
                            <span className={`text-xs ${
                                commandBusy
                                    ? "text-amber-400"
                                    : commandExitCode === 0
                                        ? "text-emerald-400"
                                        : commandExitCode !== null
                                            ? "text-red-400"
                                            : "text-zinc-500"
                            }`}>
                                {commandBusy
                                    ? "Running · Ctrl+C to interrupt"
                                    : commandExitCode !== null
                                        ? `Exit code: ${commandExitCode}`
                                        : "Connecting"}
                            </span>
                            <div className="flex gap-2">
                                {commandBusy && (
                                    <button
                                        type="button"
                                        onClick={() => void stopCustomCommand()}
                                        className="rounded-lg border border-red-900 px-4 py-2 text-sm text-red-400 hover:bg-red-950/50"
                                    >
                                        Stop
                                    </button>
                                )}
                                <button
                                    type="button"
                                    onClick={() => void closeCommandOutput()}
                                    className="rounded-lg border border-zinc-700 px-4 py-2 text-sm text-zinc-300 hover:bg-zinc-800"
                                >
                                    Close
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            )}

            {/* SSH setup dialog */}

            {setupOpen && currentSetupHost && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4">
                    <div className="w-full max-w-lg rounded-xl border border-zinc-800 bg-zinc-900 p-6 shadow-2xl">
                        <div className="mb-6">
                            <div className="text-xs font-medium uppercase tracking-wider text-blue-400">
                                SSH configuration
                            </div>

                            <h2 className="mt-2 text-xl font-semibold">
                                Connect to {currentSetupHost.hostname}
                            </h2>

                            <p className="mt-1 text-sm text-zinc-500">
                                {currentSetupHost.ip}
                            </p>

                            <p className="mt-3 text-xs text-zinc-600">
                                Server {setupIndex + 1} of {setupQueue.length}
                            </p>
                        </div>

                        {setupStage === "credentials" && (
                            <div className="space-y-4">
                                <p className="text-sm text-zinc-400">
                                    Enter your SSH credentials for the initial login.
                                    The password will not be saved.
                                </p>

                                <div>
                                    <label className="mb-1 block text-sm text-zinc-300">
                                        Username
                                    </label>

                                    <input
                                        type="text"
                                        autoComplete="username"
                                        value={sshUsername}
                                        onChange={(e) =>
                                            setSshUsername(e.target.value)
                                        }
                                        placeholder="axel"
                                        className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white outline-none transition focus:border-blue-500"
                                    />
                                </div>

                                <div>
                                    <label className="mb-1 block text-sm text-zinc-300">
                                        Password
                                    </label>

                                    <input
                                        type="password"
                                        autoComplete="current-password"
                                        value={sshPassword}
                                        onChange={(e) =>
                                            setSshPassword(e.target.value)
                                        }
                                        onKeyDown={(e) => {
                                            if (e.key === "Enter") {
                                                retrieveFingerprint();
                                            }
                                        }}
                                        className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white outline-none transition focus:border-blue-500"
                                    />
                                </div>

                                <p className="text-xs leading-relaxed text-zinc-600">
                                    The password is used only to authenticate this
                                    initial connection. It is not written to disk.
                                </p>
                            </div>
                        )}

                        {setupStage === "fingerprint" && (
                            <div className="space-y-4">
                                <p className="text-sm leading-relaxed text-zinc-400">
                                    Verify that this is the correct server before
                                    sending your password.
                                </p>

                                <div className="rounded-lg border border-zinc-700 bg-zinc-950 p-4">
                                    <div className="mb-2 text-xs text-zinc-500">
                                        SSH SHA-256 host-key fingerprint
                                    </div>

                                    <div className="break-all font-mono text-sm text-emerald-400">
                                        {fingerprint}
                                    </div>
                                </div>

                                <label className="flex cursor-pointer items-start gap-3 text-sm text-zinc-300">
                                    <input
                                        type="checkbox"
                                        checked={fingerprintConfirmed}
                                        onChange={(e) =>
                                            setFingerprintConfirmed(e.target.checked)
                                        }
                                        className="mt-1"
                                    />

                                    <span>
                                        I have verified this fingerprint and trust
                                        this server.
                                    </span>
                                </label>

                                <p className="text-xs leading-relaxed text-zinc-600">
                                    Ideally, compare this fingerprint with one
                                    obtained through a trusted channel, such as
                                    the server console.
                                </p>
                            </div>
                        )}

                        {setupError && (
                            <div className="mt-4 rounded-lg border border-red-900 bg-red-950/40 px-3 py-2 text-sm text-red-300">
                                {setupError}
                            </div>
                        )}

                        <div className="mt-6 flex justify-between gap-3">
                            <button
                                onClick={cancelSshSetup}
                                disabled={setupBusy}
                                className="rounded-lg border border-zinc-700 px-4 py-2 text-sm text-zinc-300 transition hover:bg-zinc-800 disabled:opacity-50"
                            >
                                Cancel
                            </button>

                            {setupStage === "credentials" ? (
                                <button
                                    onClick={retrieveFingerprint}
                                    disabled={setupBusy}
                                    className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white transition hover:bg-blue-500 disabled:opacity-50"
                                >
                                    {setupBusy ? "Connecting..." : "Continue"}
                                </button>
                            ) : (
                                <button
                                    onClick={authenticateAndSave}
                                    disabled={setupBusy || !fingerprintConfirmed}
                                    className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white transition hover:bg-blue-500 disabled:opacity-50"
                                >
                                    {setupBusy
                                        ? "Authenticating..."
                                        : "Authenticate and save"}
                                </button>
                            )}
                        </div>
                    </div>
                </div>
            )}
        </main>
    );
};

export const Route = createFileRoute("/dashboard")({
    component: Dashboard,
});