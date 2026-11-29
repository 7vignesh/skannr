package main

import "fmt"

type Point struct {
	X int
	Y int
}

type Shape interface {
	Area() float64
}

type (
	ID    string
	Pair  struct{ A, B int }
)

func (p Point) Dist() int {
	return p.X + p.Y
}

func (p *Point) Move(dx int) {
	p.X += dx
}

func (s *Stack[T]) Push(v T) {
	s.items = append(s.items, v)
}

func Add(a, b int) int {
	fmt.Println(a)
	return a + b
}
