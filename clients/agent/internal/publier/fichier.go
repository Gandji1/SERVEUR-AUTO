package publier

import "os"

func openSection(chemin string) (*os.File, error) { return os.Open(chemin) }
