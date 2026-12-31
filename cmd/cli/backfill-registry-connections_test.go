package cli

import (
	"testing"

	"github.com/stretchr/testify/require"
)

func TestRegistryBackfillRejectsEmptyExclusion(t *testing.T) {
	// An unset shell variable must not turn an exclusion into an all-team run.
	cmd := BackfillRegistryConnectionsCmd()
	cmd.SetArgs([]string{"--exclude-team-id", ""})
	require.ErrorContains(t, cmd.Execute(), "--exclude-team-id cannot be empty")
}
