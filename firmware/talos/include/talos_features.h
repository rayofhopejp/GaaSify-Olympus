#pragma once

// Set any flag to 0 in PlatformIO build_flags for isolated board tests.
#ifndef TALOS_NETWORK
#define TALOS_NETWORK 1
#endif
#ifndef TALOS_SPEECH
#define TALOS_SPEECH 1
#endif
#ifndef TALOS_TOUCH
#define TALOS_TOUCH 1
#endif
#ifndef TALOS_MIC
#define TALOS_MIC 1
#endif
#ifndef TALOS_CAMERA
#define TALOS_CAMERA 1
#endif
