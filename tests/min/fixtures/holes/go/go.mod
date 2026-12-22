module example.com/demo

go 1.21

toolchain go1.21.4

require github.com/a/b v1.2.3

require (
	corp.example/lib v1.0.0
	golang.org/x/text v0.3.7 // indirect
	github.com/old/thing v2.0.0+incompatible // indirect
)

exclude github.com/bad/mod v0.0.1
