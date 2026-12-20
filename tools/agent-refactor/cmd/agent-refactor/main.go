// Command agent-refactor analyzes brownfield repos and emits refactoring plans.
package main

import (
	"fmt"
	"io"
	"os"

	_ "github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/analyzers"
	_ "github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/commands"
	_ "github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/emitters"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/registry"
)

const version = "0.1.0"

func run(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		printUsage(stdout)
		return 0
	}
	if args[0] == "--version" || args[0] == "version" {
		fmt.Fprintf(stdout, "agent-refactor %s\n", version)
		return 0
	}
	cmd, ok := registry.CommandByName(args[0])
	if !ok {
		fmt.Fprintf(stderr, "unknown command %q\n\n", args[0])
		printUsage(stderr)
		return 2
	}
	return cmd.Run(args[1:], stdout, stderr)
}

func printUsage(w io.Writer) {
	fmt.Fprintf(w, "agent-refactor %s — brownfield-to-agent-optimized refactoring planner\n\n", version)
	fmt.Fprintln(w, "Usage:")
	fmt.Fprintln(w, "  agent-refactor <command> [flags]")
	cmds := registry.Commands()
	if len(cmds) > 0 {
		fmt.Fprintln(w, "\nCommands:")
		for _, c := range cmds {
			fmt.Fprintf(w, "  %-16s %s\n", c.Name(), c.Summary())
		}
	}
}

func main() {
	os.Exit(run(os.Args[1:], os.Stdout, os.Stderr))
}
