package cli

import (
	"context"
	"fmt"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/securebuildhq/securebuild/pkg/externalimage"
	"github.com/securebuildhq/securebuild/pkg/param"
	"github.com/securebuildhq/securebuild/pkg/persistence"
	"github.com/spf13/cobra"
)

func BackfillRegistryConnectionsCmd() *cobra.Command {
	var excludeTeam string
	var dryRun bool
	var timeout time.Duration
	cmd := &cobra.Command{
		Use:   "backfill-registry-connections",
		Short: "Migrate monitored repositories to registry connections across all teams",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			excludeTeam = strings.TrimSpace(excludeTeam)
			if cmd.Flags().Changed("exclude-team-id") && excludeTeam == "" {
				return fmt.Errorf("--exclude-team-id cannot be empty")
			}
			if timeout <= 0 {
				return fmt.Errorf("timeout must be positive")
			}
			source, err := param.ResolveInitSource()
			if err != nil {
				return err
			}
			ctx, err := param.Init(source, nil)
			if err != nil {
				return err
			}
			ctx, stop := signal.NotifyContext(ctx, syscall.SIGINT, syscall.SIGTERM)
			defer stop()
			ctx, cancel := context.WithTimeout(ctx, timeout)
			defer cancel()
			if err := persistence.InitPostgres(ctx); err != nil {
				return err
			}
			defer persistence.ClosePool(ctx)
			conn, err := persistence.GetPooledPostgresSessionWithTimeout(ctx, 10*time.Second)
			if err != nil {
				return err
			}
			defer conn.Release()
			return externalimage.BackfillRegistryConnections(ctx, conn.Conn(), excludeTeam, dryRun, cmd.OutOrStdout())
		},
	}
	cmd.Flags().StringVar(&excludeTeam, "exclude-team-id", "", "Skip this team's registrations")
	cmd.Flags().BoolVar(&dryRun, "dry-run", false, "validate credentials and list candidates without writing")
	cmd.Flags().DurationVar(&timeout, "timeout", time.Hour, "maximum time to run the backfill")
	return cmd
}
